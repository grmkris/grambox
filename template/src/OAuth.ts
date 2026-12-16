/**
 * `@yielded/auth` OAuth 2.1 Authorization Server for Grambox MCP (`/mcp`).
 *
 * Implements RFC 9728 Protected Resource Metadata, RFC 8414 Authorization Server Metadata,
 * RFC 7591 Dynamic Client Registration (`POST /oauth/mcp/register`), Client ID Metadata Documents (CIMD),
 * PKCE S256, token revocation, and per-grant capability (`tg:read`, `tg:post`, `tg:admin`) + per-topic scoping.
 */
import { OAuthScope, OAuthServer, Schema as AuthSchema } from '@yielded/auth'
import * as WebCrypto from '@yielded/auth/WebCrypto'
import { Effect, Layer, Option, Redacted, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import * as HttpServerRequest from 'effect/http/HttpServerRequest'
import { verifyHumanSession } from './Auth.ts'
import { CONSENT_CSS, CONSENT_CSS_PATH, renderConsentPage } from './ConsentPage.ts'
import { deriveKeyBase64Url } from './Crypto.ts'
import type { Env } from './Env.ts'
import { attempt, bodyOf, guardHeaders, json, notFound, refuse, text } from './Http.ts'
import { type McpScope, McpScopeSchema, Unavailable } from './Model.ts'
import {
  findConsentGrantIdByVersion,
  loadGrantPolicy,
  oauthPersistence,
  registeredOAuthClients,
  saveGrantPolicy,
  storeRegisteredClient,
} from './OAuthStore.ts'
import { listTopics } from './Store.ts'

const SCOPE_READ = OAuthScope.make('tg:read')
const SCOPE_POST = OAuthScope.make('tg:post')
const SCOPE_ADMIN = OAuthScope.make('tg:admin')
const ALL_SCOPES = [SCOPE_READ, SCOPE_POST, SCOPE_ADMIN] as const
const ALL_SCOPE_STRINGS = ['tg:read', 'tg:post', 'tg:admin'] as const

const McpOAuth = OAuthServer.make('mcp', { scopes: ALL_SCOPES })
const REGISTER_PATH = '/oauth/mcp/register'
const RESOURCE_META_ROOT = '/.well-known/oauth-protected-resource'
const RESOURCE_META_MCP = '/.well-known/oauth-protected-resource/mcp'

const DcrRequestSchema = Schema.Struct({
  client_name: Schema.optional(Schema.NullOr(Schema.String)),
  redirect_uris: Schema.NonEmptyArray(Schema.String),
  application_type: Schema.optional(Schema.NullOr(Schema.Literals(['web', 'native']))),
})

export interface VerifiedMcpPrincipal {
  readonly subjectId: string
  readonly email: string
  readonly grantId: string
  readonly clientId: string
  readonly scopes: ReadonlySet<McpScope>
  readonly allowedTopics: ReadonlyArray<string> | undefined
}

const isLoopback = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]'

const isValidRedirectUri = (raw: string): boolean => {
  const parsed = Option.liftThrowable((s: string) => new URL(s))(raw)
  if (Option.isNone(parsed)) return false
  const u = parsed.value
  if (u.hash !== '') return false
  if (u.protocol === 'https:') return true
  if (u.protocol === 'http:' && isLoopback(u.hostname)) return true
  return /^[a-z][a-z0-9+.-]*:$/iu.test(u.protocol) && u.protocol !== 'javascript:' && u.protocol !== 'data:'
}

const canonicalResource = (origin: string, asked: string | null): string => {
  if (asked === null || asked === '' || asked === origin || asked === `${origin}/`) return `${origin}/mcp`
  const q = asked.indexOf('?')
  const path = q === -1 ? asked : asked.slice(0, q)
  return path.endsWith('/mcp/') ? path.slice(0, -1) : path
}

const publicBasicClientId = (header: string | null): string | undefined => {
  const match = /^Basic ([A-Za-z0-9+/]+=*)$/iu.exec(header ?? '')?.[1]
  if (match === undefined) return undefined
  const decoded = Option.liftThrowable((s: string) => atob(s))(match)
  if (Option.isNone(decoded)) return undefined
  const colon = decoded.value.indexOf(':')
  if (colon < 0 || decoded.value.slice(colon + 1) !== '') return undefined
  return Option.getOrUndefined(
    Option.liftThrowable((raw: string) => decodeURIComponent(raw.replaceAll('+', ' ')))(decoded.value.slice(0, colon)),
  )
}

const parseScopeList = (raw: ReadonlyArray<string>): ReadonlyArray<McpScope> => {
  const out: McpScope[] = []
  for (const item of raw) {
    const parsed = Schema.decodeUnknownOption(McpScopeSchema)(item)
    if (Option.isSome(parsed) && !out.includes(parsed.value)) out.push(parsed.value)
  }
  return out
}

const buildOAuthLayer = (env: Env, origin: string) =>
  Effect.gen(function* () {
    const keyMaterial = yield* attempt(() => deriveKeyBase64Url(env.SESSION_SECRET, 'oauth-signing'))
    let activeGrantId: string | undefined
    const persistence = oauthPersistence(env.DB, (grantId) => {
      activeGrantId = grantId
    })
    const identity = Layer.succeed(
      McpOAuth.Identity,
      McpOAuth.Identity.of({
        current: Effect.gen(function* () {
          const req = yield* HttpServerRequest.HttpServerRequest
          const web = yield* HttpServerRequest.toWeb(req).pipe(Effect.mapError(() => new OAuthServer.Unavailable()))
          const session = yield* verifyHumanSession(web, env).pipe(Effect.mapError(() => new OAuthServer.Unavailable()))
          return session === undefined ? undefined : AuthSchema.SubjectId.make(session.subjectId)
        }),
      }),
    )
    const authorization = Layer.succeed(
      McpOAuth.Authorization,
      McpOAuth.Authorization.of({
        authorize: ({ scopes }) =>
          Effect.gen(function* () {
            if (activeGrantId === undefined) return { scopes, claims: { allowedTopics: ['*'] } }
            const policy = yield* loadGrantPolicy(env.DB, activeGrantId).pipe(
              Effect.mapError(() => new OAuthServer.Unavailable()),
            )
            if (policy === undefined) return { scopes, claims: { allowedTopics: ['*'] } }
            const allowedSet = new Set<string>(policy.scopes)
            const narrowed = scopes.filter((s) => allowedSet.has(s))
            return {
              scopes: narrowed,
              claims: { allowedTopics: [...policy.allowedTopics] },
            }
          }),
      }),
    )
    const consentRenderer = Layer.succeed(
      OAuthServer.ConsentRenderer,
      OAuthServer.ConsentRenderer.of({
        render: (consent) =>
          Effect.gen(function* () {
            const topics = yield* listTopics(env).pipe(Effect.mapError(() => new OAuthServer.Unavailable()))
            return renderConsentPage({
              title: env.TITLE || 'Grambox',
              consent,
              topics,
            })
          }),
      }),
    )
    return McpOAuth.layer({
      origin,
      resource: `${origin}/mcp`,
      clients: [],
      clientMetadata: { allowedOrigins: 'public' },
      loginPath: '/login/mcp',
      keys: { activeKeyId: 'k1', keys: [{ id: 'k1', material: Redacted.make(keyMaterial) }] },
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(OAuthServer.Persistence, persistence),
          Layer.succeed(McpOAuth.Clients, McpOAuth.Clients.of(registeredOAuthClients(env.DB))),
          consentRenderer,
          identity,
          authorization,
          FetchHttpClient.layer,
        ),
      ),
      Layer.provide(WebCrypto.layer),
    )
  })

const withOAuthServer = <A, E>(
  env: Env,
  origin: string,
  use: (server: (typeof McpOAuth.Service)['Service']) => Effect.Effect<A, E>,
): Effect.Effect<A, E | Unavailable> =>
  Effect.gen(function* () {
    const layer = yield* buildOAuthLayer(env, origin)
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const ctx = yield* Layer.build(layer).pipe(Effect.mapError((cause) => new Unavailable({ cause })))
        const server = yield* Effect.provide(McpOAuth.Service, ctx)
        return yield* use(server)
      }),
    )
  })

const normalizeScopeParam = (params: URLSearchParams): void => {
  if (params.getAll('scope').length > 1) return
  const raw = (params.get('scope') ?? '').trim()
  const known = new Set<string>(ALL_SCOPE_STRINGS)
  const kept = raw.split(/\s+/u).filter((token) => known.has(token))
  params.set('scope', kept.length > 0 ? kept.join(' ') : ALL_SCOPE_STRINGS.join(' '))
}

const normalizeAuthorizeGet = (origin: string, request: Request): Request => {
  const url = new URL(request.url)
  if (url.search === '') return request
  const params = new URLSearchParams(url.search)
  if (params.getAll('resource').length <= 1) params.set('resource', canonicalResource(origin, params.get('resource')))
  normalizeScopeParam(params)
  params.delete('prompt')
  params.delete('nonce')
  params.delete('max_age')
  params.delete('response_mode')
  const challenge = params.get('code_challenge')
  if (challenge !== null && challenge.endsWith('=')) params.set('code_challenge', challenge.replace(/=+$/u, ''))
  url.search = params.toString()
  return new Request(url, request)
}

const recordConsentChoices = Effect.fn('grambox.oauth.recordConsent')(function* (
  request: Request,
  env: Env,
  csrf: string,
  form: URLSearchParams,
) {
  const session = yield* verifyHumanSession(request, env)
  if (session === undefined) return 'approve'
  const grantId = yield* findConsentGrantIdByVersion(env.DB, csrf)
  if (grantId === undefined) return 'approve'
  const chosenScopes = parseScopeList(form.getAll('granted_scope'))
  if (chosenScopes.length === 0) return 'deny'
  const topicMode = form.get('topic_mode') === 'selected' ? 'selected' : 'all'
  const chosenTopics = form
    .getAll('allowed_topic')
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t !== '')
  const allowedTopics = topicMode === 'selected' && chosenTopics.length > 0 ? chosenTopics : ['*']
  yield* saveGrantPolicy(env.DB, { grantId, scopes: chosenScopes, allowedTopics, clientName: '' })
  return 'approve'
})

const handleConsentPost = Effect.fn('grambox.oauth.consentPost')(function* (
  request: Request,
  env: Env,
  server: (typeof McpOAuth.Service)['Service'],
) {
  const form = new URLSearchParams(yield* attempt(() => request.text()))
  const csrf = form.get('csrf') ?? ''
  const rawDecision = form.get('decision') ?? 'deny'
  const decision =
    rawDecision === 'approve' && csrf !== '' ? yield* recordConsentChoices(request, env, csrf, form) : rawDecision
  const cleanForm = new URLSearchParams({ csrf, decision })
  const cleanHeaders = new Headers(request.headers)
  cleanHeaders.set('content-type', 'application/x-www-form-urlencoded')
  const cleanReq = new Request(request.url, { method: 'POST', headers: cleanHeaders, body: cleanForm.toString() })
  return yield* server.handle(cleanReq)
})

const normalizeTokenPost = Effect.fn('grambox.oauth.normalizeToken')(function* (origin: string, request: Request) {
  if (!(request.headers.get('content-type') ?? '').includes('application/x-www-form-urlencoded')) return request
  const body = yield* attempt(() => request.text())
  const form = new URLSearchParams(body)
  const headers = new Headers(request.headers)
  if (form.getAll('resource').length <= 1) {
    form.set('resource', canonicalResource(origin, form.get('resource')))
  }
  const basicClient = publicBasicClientId(headers.get('authorization'))
  const formClients = form.getAll('client_id')
  if (basicClient !== undefined && basicClient !== '' && (formClients.length === 0 || formClients[0] === basicClient)) {
    headers.delete('authorization')
    if (formClients.length === 0) form.set('client_id', basicClient)
  }
  return new Request(request.url, { method: 'POST', headers, body: form.toString() })
})

const handleRegister = Effect.fn('grambox.oauth.register')(function* (request: Request, env: Env) {
  const input = yield* bodyOf(request, Schema.decodeUnknownOption(DcrRequestSchema), 'invalid_client_metadata')
  if (input.redirect_uris.length > 16 || !input.redirect_uris.every(isValidRedirectUri)) {
    return yield* refuse(400, 'invalid_redirect_uri')
  }
  const hexBytes = new Uint8Array(16)
  crypto.getRandomValues(hexBytes)
  const finalId = `dcr_${Array.from(hexBytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
  const name = (input.client_name ?? 'MCP Client').trim().slice(0, 80) || 'MCP Client'
  const applicationType = input.application_type ?? 'native'
  yield* storeRegisteredClient(env.DB, {
    clientId: finalId,
    name,
    redirectUris: input.redirect_uris,
    applicationType,
  })
  return json(
    {
      client_id: finalId,
      client_name: name,
      redirect_uris: input.redirect_uris,
      application_type: applicationType,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    201,
  )
})

export const isOAuthPath = (pathname: string): boolean =>
  pathname === RESOURCE_META_ROOT ||
  pathname === RESOURCE_META_MCP ||
  pathname === McpOAuth.paths.metadata ||
  pathname === REGISTER_PATH ||
  pathname === CONSENT_CSS_PATH ||
  pathname === McpOAuth.paths.authorize ||
  pathname === McpOAuth.paths.token ||
  pathname === McpOAuth.paths.revoke

const handleAsMetadata = Effect.fn('grambox.oauth.asMetadata')(function* (
  request: Request,
  origin: string,
  server: (typeof McpOAuth.Service)['Service'],
) {
  const res = yield* server.handle(request)
  if (!res.ok) return res
  const raw: unknown = yield* attempt(() => res.json())
  const parsed = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))(raw)
  if (Option.isNone(parsed)) return text('Invalid OAuth metadata', 502)
  return json({ ...parsed.value, registration_endpoint: `${origin}${REGISTER_PATH}` })
})

const dispatchOAuthServer = (
  request: Request,
  env: Env,
  origin: string,
  path: string,
  server: (typeof McpOAuth.Service)['Service'],
) => {
  if (path === McpOAuth.paths.metadata && request.method === 'GET') return handleAsMetadata(request, origin, server)
  if (path === McpOAuth.paths.authorize && request.method === 'GET') {
    return server.handle(normalizeAuthorizeGet(origin, request))
  }
  if (path === McpOAuth.paths.authorize && request.method === 'POST') return handleConsentPost(request, env, server)
  if (path === McpOAuth.paths.token && request.method === 'POST') {
    return Effect.flatMap(normalizeTokenPost(origin, request), (req) => server.handle(req))
  }
  if (path === McpOAuth.paths.revoke && request.method === 'POST') return server.handle(request)
  return Effect.succeed(notFound())
}

export const handleOAuth = Effect.fn('grambox.oauth.handle')(function* (request: Request, env: Env) {
  const url = new URL(request.url)
  const origin = url.origin
  const path = url.pathname
  if (path === CONSENT_CSS_PATH && request.method === 'GET') {
    return new Response(CONSENT_CSS, {
      status: 200,
      headers: { ...guardHeaders, 'content-type': 'text/css; charset=utf-8', 'cache-control': 'public, max-age=3600' },
    })
  }
  if (path === REGISTER_PATH && request.method === 'POST') return yield* handleRegister(request, env)
  if ((path === RESOURCE_META_ROOT || path === RESOURCE_META_MCP) && request.method === 'GET') {
    return json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      scopes_supported: [...ALL_SCOPE_STRINGS],
      bearer_methods_supported: ['header'],
    })
  }
  return yield* withOAuthServer(env, origin, (server) => dispatchOAuthServer(request, env, origin, path, server))
})

export const revokeOAuthGrant = Effect.fn('grambox.oauth.revokeGrant')(function* (
  env: Env,
  origin: string,
  grantId: string,
) {
  yield* withOAuthServer(env, origin, (server) =>
    server.revoke(grantId).pipe(Effect.mapError((cause) => new Unavailable({ cause }))),
  )
})

export const wwwAuthenticateHeader = (origin: string, error?: string): string => {
  const parts = [`Bearer resource_metadata="${origin}${RESOURCE_META_MCP}"`]
  if (error !== undefined) parts.push(`error="${error}"`)
  return parts.join(', ')
}

export const verifyMcpBearer = Effect.fn('grambox.oauth.verifyBearer')(function* (request: Request, env: Env) {
  const auth = request.headers.get('authorization') ?? ''
  const token = /^Bearer\s+(\S+)$/iu.exec(auth.trim())?.[1]
  if (token === undefined || token === '') return undefined
  const origin = new URL(request.url).origin
  return yield* withOAuthServer(env, origin, (server) =>
    server.verify(Redacted.make(token)).pipe(
      Effect.map((access): VerifiedMcpPrincipal => {
        const scopes = new Set<McpScope>()
        for (const s of access.scopes) {
          const parsed = Schema.decodeUnknownOption(McpScopeSchema)(s)
          if (Option.isSome(parsed)) scopes.add(parsed.value)
        }
        const rawTopics = access.claims?.['allowedTopics']
        const decodedTopics = Schema.decodeUnknownOption(Schema.Array(Schema.String))(rawTopics)
        const topics = Option.isSome(decodedTopics) ? decodedTopics.value : undefined
        const allowedTopics = topics === undefined || topics.length === 0 || topics.includes('*') ? undefined : topics
        return {
          subjectId: access.subjectId,
          email: access.subjectId,
          grantId: access.grantId,
          clientId: access.clientId,
          scopes,
          allowedTopics,
        }
      }),
      Effect.catchTag('OAuthServerInvalidToken', () => Effect.succeed(undefined)),
      Effect.mapError((cause) => new Unavailable({ cause })),
    ),
  )
})
