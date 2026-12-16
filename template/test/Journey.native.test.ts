/**
 * Native workerd + Alchemy v2 local dev integration test:
 * - Boots the real Worker with D1 migrations, R2 bucket, Vite static assets, and local SendEmail
 * - Verifies Telegram webhook ingest + FTS5 archive, @yielded/auth OTP sign-in, and OAuth 2.1 DCR+PKCE /mcp search
 */
import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Test from '@alchemy.run/test/Bun'
import * as Alchemy from 'alchemy'
import { expect } from 'bun:test'
import { Effect, Schema } from 'effect'
import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { GramboxConfig } from '../grambox.config.ts'
import { authCsrf } from '../src/AuthContract.ts'
import { randomToken, toBase64Url } from '../src/Crypto.ts'
import { resources } from '../stack.ts'

const webhookSecret = `whsec_${randomToken(18)}`
process.env['GRAMBOX_SESSION_SECRET'] = randomToken(32)
process.env['TELEGRAM_BOT_TOKEN'] = '123456:NATIVE_TEST_TOKEN'
process.env['TELEGRAM_WEBHOOK_SECRET'] = webhookSecret
process.env['TELEGRAM_CHAT_ID'] = '-100555999'

const config: GramboxConfig = {
  name: 'grambox-native-test',
  title: 'Grambox Native',
  account: '00000000000000000000000000000000',
  host: undefined,
  chatId: '-100555999',
  topics: [{ slug: 'media', name: 'Media' }],
  auth: {
    emails: ['owner@example.com'],
    sessionDays: 30,
    emailFrom: 'noreply@example.com',
  },
  names: { 'owner@example.com': 'Owner' },
  credentials: '.local/cloud.env',
  gramboxEnv: '.local/grambox.env',
}

const Stack = Alchemy.Stack(
  'GramboxNative',
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  resources(config),
)

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  stage: 'grambox-native',
  dev: true,
  providers: Cloudflare.providers(),
  state: Alchemy.localState(),
  sidecar: { omitEnv: ['CLOUDFLARE_'] },
})

const stack = beforeAll(deploy(Stack), { timeout: 180_000 })
afterAll(destroy(Stack), { timeout: 60_000 })

const cookiePair = (res: Response): string => (res.headers.get('set-cookie') ?? '').split(';')[0] ?? ''

const findLatestEmailCode = (): string => {
  const emailDir = join(process.cwd(), '.alchemy', 'local', 'email', 'text')
  const latest = readdirSync(emailDir)
    .filter((name) => name.endsWith('.txt'))
    .toSorted()
    .at(-1)
  if (latest === undefined) throw new Error(`No local email captured in ${emailDir}`)
  const text = readFileSync(join(emailDir, latest), 'utf8')
  const match = /\b(\d{6})\b/u.exec(text)
  if (match === null) throw new Error(`No 6-digit OTP in ${latest}`)
  return match[1] ?? ''
}

const DcrResp = Schema.Struct({ client_id: Schema.String })
const TokenResp = Schema.Struct({ access_token: Schema.String })
const ToolCallResult = Schema.Struct({
  result: Schema.Struct({
    isError: Schema.Boolean,
    content: Schema.Array(Schema.Struct({ text: Schema.String })),
  }),
})

const runJourney = async (url: string) => {
  const spa = await fetch(`${url}/`)
  expect(spa.status).toBe(200)
  expect(await spa.text()).toContain('<div id="root">')
  expect((await fetch(`${url}/api/me`)).status).toBe(401)

  const unauthMcp = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  })
  expect(unauthMcp.status).toBe(401)
  expect(unauthMcp.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource/mcp')

  // Webhook ingest into real D1 + FTS5
  const whRes = await fetch(`${url}/webhook/telegram`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': webhookSecret,
    },
    body: JSON.stringify({
      update_id: 1,
      message: {
        message_id: 42,
        message_thread_id: 5,
        date: 1_765_000_000,
        chat: { id: -100555999, title: 'Native HQ', is_forum: true },
        from: { id: 101, first_name: 'Alex' },
        text: 'Hello from workerd native webhook',
      },
    }),
  })
  expect(whRes.status).toBe(200)

  try {
    rmSync(join(process.cwd(), '.alchemy', 'local', 'email'), { recursive: true, force: true })
  } catch {
    // ignore
  }
  const otpReq = await fetch(`${url}/api/auth/email/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [authCsrf.header]: authCsrf.value, origin: url },
    body: JSON.stringify({ email: 'owner@example.com' }),
  })
  expect(otpReq.status).toBe(200)
  const code = findLatestEmailCode()
  const otpVer = await fetch(`${url}/api/auth/email/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [authCsrf.header]: authCsrf.value, origin: url },
    body: JSON.stringify({ email: 'owner@example.com', code }),
  })
  expect(otpVer.status).toBe(200)
  const sessionCookie = cookiePair(otpVer)
  expect((await fetch(`${url}/api/me`, { headers: { cookie: sessionCookie } })).status).toBe(200)

  // OAuth 2.1 DCR + PKCE S256 + Consent + MCP search
  const redirectUri = 'http://127.0.0.1:43211/callback'
  const regRes = await fetch(`${url}/oauth/mcp/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Workerd Grambox MCP', redirect_uris: [redirectUri] }),
  })
  expect(regRes.status).toBe(201)
  const { client_id: clientId } = Schema.decodeUnknownSync(DcrResp)(await regRes.json())

  const verifier = 'native-workerd-pkce-verifier-with-plenty-of-entropy-987654'
  const challenge = toBase64Url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
  )
  const authUrl = new URL(`${url}/oauth/mcp/authorize`)
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('client_id', clientId)
  authUrl.searchParams.set('redirect_uri', redirectUri)
  authUrl.searchParams.set('code_challenge', challenge)
  authUrl.searchParams.set('code_challenge_method', 'S256')
  const startRes = await fetch(authUrl, { redirect: 'manual', headers: { cookie: sessionCookie } })
  expect(startRes.status).toBe(303)
  const consentCookie = cookiePair(startRes)

  const consentGet = await fetch(`${url}/oauth/mcp/authorize`, {
    headers: { cookie: `${sessionCookie}; ${consentCookie}` },
  })
  const csrf = /name="csrf"\s+value="([^"]+)"/u.exec(await consentGet.text())?.[1] ?? ''
  const consentForm = new URLSearchParams()
  consentForm.set('csrf', csrf)
  consentForm.set('decision', 'approve')
  consentForm.append('granted_scope', 'tg:read')
  consentForm.set('topic_mode', 'all')

  const approveRes = await fetch(`${url}/oauth/mcp/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: url,
      cookie: `${sessionCookie}; ${consentCookie}`,
    },
    body: consentForm.toString(),
  })
  expect(approveRes.status).toBe(303)
  const authCode = new URL(approveRes.headers.get('location') ?? '').searchParams.get('code') ?? ''

  const tokRes = await fetch(`${url}/oauth/mcp/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      code: authCode,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }).toString(),
  })
  expect(tokRes.status).toBe(200)
  const { access_token: accessToken } = Schema.decodeUnknownSync(TokenResp)(await tokRes.json())

  const mcpRes = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'tg_search', arguments: { query: 'workerd' } },
    }),
  })
  expect(mcpRes.status).toBe(200)
  const parsed = Schema.decodeUnknownSync(ToolCallResult)(await mcpRes.json()).result
  expect(parsed.isError).toBe(false)
  expect(parsed.content[0]?.text).toContain('Hello from workerd native webhook')
}

test(
  'end-to-end workerd journey: webhook ingest, @yielded/auth OTP, OAuth 2.1 DCR+PKCE+Consent, and /mcp search',
  Effect.gen(function* () {
    const { url: rawUrl } = yield* stack
    yield* Effect.promise(() => runJourney(rawUrl.replace(/\/+$/u, '')))
  }),
  { timeout: 120_000 },
)
