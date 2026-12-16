/**
 * In-memory SQLite D1 double (`node:sqlite`, running real migrations), in-memory R2 bucket double with Range support,
 * fake Telegram Bot API transport, and `@yielded/auth` + OAuth 2.1 PKCE helpers for unit tests.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { Effect, Schema } from 'effect'
import { authCsrf } from '../src/AuthContract.ts'
import { toBase64Url } from '../src/Crypto.ts'
import type { EmailSenderBinding, Env, SendEmailPayload } from '../src/Env.ts'
import type { McpScope } from '../src/Model.ts'
import { upsertTopic } from '../src/Store.ts'
import type { TelegramTransport } from '../src/Telegram.ts'
import { handleFetch } from '../src/Worker.ts'

const migrationsDir = join(import.meta.dirname, '..', 'migrations')
const migrationSqls = readdirSync(migrationsDir)
  .filter((name) => name.endsWith('.sql'))
  .toSorted()
  .map((name) => readFileSync(join(migrationsDir, name), 'utf8'))

const toSqlParam = (value: unknown): SQLInputValue => {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  return JSON.stringify(value)
}

const makeMeta = (changes: number): D1Meta & Record<string, unknown> => ({
  duration: 0,
  size_after: 0,
  rows_read: 0,
  rows_written: changes,
  last_row_id: 0,
  changed_db: changes > 0,
  changes,
})

class FakePreparedStatement implements D1PreparedStatement {
  private readonly db: DatabaseSync
  readonly sql: string
  private readonly params: ReadonlyArray<SQLInputValue>

  constructor(db: DatabaseSync, sql: string, params: ReadonlyArray<SQLInputValue> = []) {
    this.db = db
    this.sql = sql
    this.params = params
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return new FakePreparedStatement(this.db, this.sql, values.map(toSqlParam))
  }

  first<T = unknown>(colName?: string): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.params)
    if (row === undefined) return Promise.resolve(null)
    if (colName !== undefined && typeof row === 'object' && row !== null && colName in row) {
      const record = Object.fromEntries(Object.entries(row))
      return Promise.resolve(record[colName] as T)
    }
    return Promise.resolve(row as T)
  }

  run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const upper = this.sql.trimStart().toUpperCase()
    if (upper.startsWith('SELECT') || upper.includes(' RETURNING ')) {
      const rows = this.db.prepare(this.sql).all(...this.params)
      return Promise.resolve({
        results: rows.map((row) => ({ ...row }) as T),
        success: true,
        meta: makeMeta(upper.startsWith('SELECT') ? 0 : rows.length),
      })
    }
    const res = this.db.prepare(this.sql).run(...this.params)
    return Promise.resolve({
      results: [],
      success: true,
      meta: makeMeta(Number(res.changes)),
    })
  }

  all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const rows = this.db.prepare(this.sql).all(...this.params)
    return Promise.resolve({
      results: rows.map((row) => ({ ...row }) as T),
      success: true,
      meta: makeMeta(0),
    })
  }

  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>
  raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[] | [string[], ...T[]]> {
    const rows = this.db.prepare(this.sql).all(...this.params)
    const values = rows.map((row) => Object.values(row) as T)
    if (options?.columnNames === true) {
      const cols = rows[0] === undefined ? [] : Object.keys(rows[0])
      return Promise.resolve([cols, ...values])
    }
    return Promise.resolve(values)
  }
}

const createTestD1 = (): D1Database => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON;')
  for (const sql of migrationSqls) sqlite.exec(sql)

  return {
    prepare: (query: string) => new FakePreparedStatement(sqlite, query),
    batch: async <T = unknown>(statements: D1PreparedStatement[]) => {
      const out: D1Result<T>[] = []
      for (const stmt of statements) out.push(await stmt.run<T>())
      return out
    },
    exec: (query: string) => {
      sqlite.exec(query)
      return Promise.resolve({ count: 1, duration: 0 })
    },
    withSession: () => {
      throw new Error('withSession not used in unit tests')
    },
    dump: () => Promise.resolve(new ArrayBuffer(0)),
  }
}

const makeR2Body = (bytes: Uint8Array) => {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return {
    size: copy.byteLength,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(copy)
        controller.close()
      },
    }),
    arrayBuffer: () => Promise.resolve(copy.buffer),
    text: () => Promise.resolve(new TextDecoder().decode(copy)),
  }
}

const createTestR2 = (): { readonly bucket: R2Bucket; readonly store: Map<string, Uint8Array> } => {
  const store = new Map<string, Uint8Array>()
  const bucket: Partial<R2Bucket> = {
    head: (key: string) => {
      const val = store.get(key)
      return Promise.resolve(val === undefined ? null : ({ key, size: val.byteLength } as R2Object))
    },
    put: async (key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob) => {
      const bytes =
        value instanceof Uint8Array
          ? new Uint8Array(value)
          : value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : typeof value === 'string'
              ? new TextEncoder().encode(value)
              : new Uint8Array(0)
      store.set(key, bytes)
      return { key, size: bytes.byteLength } as R2Object
    },
    get: (key: string, opts?: R2GetOptions) => {
      const val = store.get(key)
      if (val === undefined) return Promise.resolve(null)
      const range = opts?.range
      if (range !== undefined && 'offset' in range && range.offset !== undefined && range.length !== undefined) {
        const sliced = val.subarray(range.offset, range.offset + range.length)
        return Promise.resolve(makeR2Body(sliced) as R2ObjectBody)
      }
      return Promise.resolve(makeR2Body(val) as R2ObjectBody)
    },
    delete: (keys: string | string[]) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k)
      return Promise.resolve()
    },
  }
  return { bucket: bucket as R2Bucket, store }
}

interface FakeTelegramState {
  readonly calls: Array<{ readonly method: string; readonly url: string; readonly body: string | FormData | null }>
  readonly files: Map<string, { readonly path: string; readonly bytes: Uint8Array }>
  nextMessageId: number
  nextThreadId: number
  webhookUrl: string
}

const SEND_METHODS = new Set(['sendMessage', 'sendPhoto', 'sendVideo', 'sendAudio', 'sendDocument'])
const BOOL_METHODS = new Set(['editForumTopic', 'closeForumTopic', 'reopenForumTopic'])

const parseJsonObj = (raw: string | FormData | null): Record<string, unknown> => {
  if (typeof raw !== 'string') return {}
  return JSON.parse(raw) as Record<string, unknown>
}

const serveFileDownload = (state: FakeTelegramState, url: string): Response => {
  const rest = url.slice(url.indexOf('/file/bot') + '/file/bot'.length)
  const filePath = rest.slice(rest.indexOf('/') + 1)
  state.calls.push({ method: 'download', url, body: null })
  for (const entry of state.files.values()) {
    if (entry.path === filePath) {
      const copy = new Uint8Array(entry.bytes.byteLength)
      copy.set(entry.bytes)
      return new Response(copy, { status: 200 })
    }
  }
  return new Response('not found', { status: 404 })
}

const dispatchFakeMethod = (state: FakeTelegramState, method: string, rawBody: string | FormData | null): Response => {
  const obj = parseJsonObj(rawBody)
  if (method === 'getMe') {
    return Response.json({ ok: true, result: { id: 999_001, username: 'test_hq_bot', first_name: 'TestHQ' } })
  }
  if (method === 'getWebhookInfo') {
    return Response.json({ ok: true, result: { url: state.webhookUrl, pending_update_count: 0 } })
  }
  if (method === 'setWebhook') {
    state.webhookUrl = typeof obj['url'] === 'string' ? obj['url'] : ''
    return Response.json({ ok: true, result: true })
  }
  if (method === 'createForumTopic') {
    state.nextThreadId += 1
    return Response.json({
      ok: true,
      result: { message_thread_id: state.nextThreadId, name: typeof obj['name'] === 'string' ? obj['name'] : 'Topic' },
    })
  }
  if (BOOL_METHODS.has(method)) return Response.json({ ok: true, result: true })
  if (method === 'getFile') {
    const fileId = typeof obj['file_id'] === 'string' ? obj['file_id'] : ''
    const found = state.files.get(fileId)
    if (found === undefined) return Response.json({ ok: false, error_code: 400, description: 'file not found' })
    return Response.json({
      ok: true,
      result: {
        file_id: fileId,
        file_unique_id: `u_${fileId}`,
        file_size: found.bytes.byteLength,
        file_path: found.path,
      },
    })
  }
  if (SEND_METHODS.has(method)) {
    state.nextMessageId += 1
    return Response.json({ ok: true, result: { message_id: state.nextMessageId, date: 1_765_000_000 } })
  }
  return Response.json({ ok: false, error_code: 404, description: `Unhandled fake method ${method}` })
}

const createFakeTelegram = (): {
  readonly transport: TelegramTransport
  readonly state: FakeTelegramState
} => {
  const state: FakeTelegramState = {
    calls: [],
    files: new Map(),
    nextMessageId: 500,
    nextThreadId: 50,
    webhookUrl: '',
  }

  const transport: TelegramTransport = (url, init) => {
    if (url.includes('/file/bot')) return Promise.resolve(serveFileDownload(state, url))
    const method = url.slice(url.lastIndexOf('/') + 1)
    const rawBody = init?.body instanceof FormData ? init.body : typeof init?.body === 'string' ? init.body : null
    state.calls.push({ method, url, body: rawBody })
    return Promise.resolve(dispatchFakeMethod(state, method, rawBody))
  }

  return { transport, state }
}

export interface TestHarness {
  readonly env: Env
  readonly sentEmails: SendEmailPayload[]
  readonly r2Store: Map<string, Uint8Array>
  readonly telegram: FakeTelegramState
  readonly transport: TelegramTransport
}

export const seedStandardTopics = (db: D1Database) =>
  Effect.runPromise(
    Effect.all([
      upsertTopic(db, { chatId: '-1005550001', threadId: 3, slug: 'payments', name: 'Payments' }),
      upsertTopic(db, { chatId: '-1005550001', threadId: 5, slug: 'media', name: 'Media' }),
    ]),
  )

export const createTestHarness = (overrides: Partial<Env> = {}): TestHarness => {
  const sentEmails: SendEmailPayload[] = []
  const sendEmail: EmailSenderBinding = {
    send: (msg) => {
      sentEmails.push(msg)
      return Promise.resolve({ messageId: `em_${sentEmails.length}` })
    },
  }
  const { bucket, store } = createTestR2()
  const { transport, state } = createFakeTelegram()

  const env: Env = {
    DB: createTestD1(),
    BLOBS: bucket,
    SEND_EMAIL: sendEmail,
    TITLE: 'Test Grambox',
    TEAM_EMAILS: JSON.stringify(['owner@example.com']),
    NAMES: JSON.stringify({ 'owner@example.com': 'Owner' }),
    SESSION_SECRET: 'test-session-secret-with-plenty-of-entropy-123456',
    SESSION_DAYS: '30',
    AUTH_EMAIL_FROM: 'noreply@example.com',
    TELEGRAM_BOT_TOKEN: '123456:TEST_TOKEN',
    TELEGRAM_WEBHOOK_SECRET: 'whsec_test_secret_token_123456',
    PRIMARY_CHAT_ID: '-1005550001',
    ALLOWED_USER_IDS: '101,102',
    SEED_TOPICS_JSON: JSON.stringify([
      { slug: 'media', name: 'Media' },
      { slug: 'payments', name: 'Payments' },
    ]),
    MAX_POSTS_PER_HOUR: '100',
    MAX_MIRROR_BYTES: '20971520',
    ...overrides,
  }

  return { env, sentEmails, r2Store: store, telegram: state, transport }
}

const ORIGIN = 'https://tg.example.com'

export const signInAsOwner = async (harness: TestHarness, email = 'owner@example.com'): Promise<string> => {
  const reqRes = await handleFetch(
    new Request(`${ORIGIN}/api/auth/email/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [authCsrf.header]: authCsrf.value, origin: ORIGIN },
      body: JSON.stringify({ email }),
    }),
    harness.env,
    { transport: harness.transport },
  )
  if (reqRes.status !== 200) throw new Error(`OTP request failed: ${reqRes.status}`)
  const latest = harness.sentEmails.at(-1)?.text ?? ''
  const code = /\b(\d{6})\b/u.exec(latest)?.[1] ?? ''
  const verRes = await handleFetch(
    new Request(`${ORIGIN}/api/auth/email/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [authCsrf.header]: authCsrf.value, origin: ORIGIN },
      body: JSON.stringify({ email, code }),
    }),
    harness.env,
    { transport: harness.transport },
  )
  if (verRes.status !== 200) throw new Error(`OTP verify failed: ${verRes.status}`)
  return (verRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
}

const DcrResp = Schema.Struct({ client_id: Schema.String })
const TokenResp = Schema.Struct({ access_token: Schema.String })

export const acquireOAuthToken = async (
  harness: TestHarness,
  sessionCookie: string,
  options: { readonly scopes: ReadonlyArray<McpScope>; readonly allowedTopics?: ReadonlyArray<string> },
): Promise<string> => {
  const redirectUri = 'http://127.0.0.1:43211/callback'
  const regRes = await handleFetch(
    new Request(`${ORIGIN}/oauth/mcp/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Unit MCP', redirect_uris: [redirectUri] }),
    }),
    harness.env,
    { transport: harness.transport },
  )
  const { client_id: clientId } = Schema.decodeUnknownSync(DcrResp)(await regRes.json())

  const verifier = 'unit-test-pkce-verifier-with-plenty-of-entropy-987654321'
  const challenge = toBase64Url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
  )
  const authUrl = new URL(`${ORIGIN}/oauth/mcp/authorize`)
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('client_id', clientId)
  authUrl.searchParams.set('redirect_uri', redirectUri)
  authUrl.searchParams.set('code_challenge', challenge)
  authUrl.searchParams.set('code_challenge_method', 'S256')

  const startRes = await handleFetch(new Request(authUrl, { headers: { cookie: sessionCookie } }), harness.env, {
    transport: harness.transport,
  })
  const consentCookie = (startRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  const consentGet = await handleFetch(
    new Request(`${ORIGIN}/oauth/mcp/authorize`, { headers: { cookie: `${sessionCookie}; ${consentCookie}` } }),
    harness.env,
    { transport: harness.transport },
  )
  const csrf = /name="csrf"\s+value="([^"]+)"/u.exec(await consentGet.text())?.[1] ?? ''
  const form = new URLSearchParams()
  form.set('csrf', csrf)
  form.set('decision', 'approve')
  for (const s of options.scopes) form.append('granted_scope', s)
  if (options.allowedTopics !== undefined && options.allowedTopics.length > 0) {
    form.set('topic_mode', 'selected')
    for (const t of options.allowedTopics) form.append('allowed_topic', t)
  } else {
    form.set('topic_mode', 'all')
  }

  const approveRes = await handleFetch(
    new Request(`${ORIGIN}/oauth/mcp/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: ORIGIN,
        cookie: `${sessionCookie}; ${consentCookie}`,
      },
      body: form.toString(),
    }),
    harness.env,
    { transport: harness.transport },
  )
  const code = new URL(approveRes.headers.get('location') ?? '').searchParams.get('code') ?? ''
  const tokRes = await handleFetch(
    new Request(`${ORIGIN}/oauth/mcp/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    }),
    harness.env,
    { transport: harness.transport },
  )
  return Schema.decodeUnknownSync(TokenResp)(await tokRes.json()).access_token
}
