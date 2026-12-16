/**
 * `@yielded/auth` runtime for Grambox:
 * - Stateful D1 sessions (`__Host-grambox-session` on HTTPS, `grambox-session` on HTTP loopback)
 * - 6-digit Email OTP verification issuing genuine `@yielded/auth` stateful sessions
 * - WebAuthn Passkeys (sign-in + enrollment + management) via `@yielded/auth-simplewebauthn/Server`
 */
import * as D1Client from '@effect/sql-d1/D1Client'
import { Auth, Http, Passkey, Schema as AuthSchema, Sessions } from '@yielded/auth'
import * as WebCrypto from '@yielded/auth/WebCrypto'
import { databaseLayer } from '@yielded/auth-persistence-drizzle/D1'
import * as SimpleWebAuthnServer from '@yielded/auth-simplewebauthn/Server'
import { DateTime, Effect, Layer, Option, Redacted, Schema } from 'effect'
import * as HttpRouter from 'effect/http/HttpRouter'
import * as HttpServer from 'effect/http/HttpServer'
import {
  AccountClaims,
  AppAuth,
  AuthPersist,
  authCsrf,
  authRequirement,
  authStorage,
  sessionConfig,
  sessionCookieName,
} from './AuthSchema.ts'
import { displayNameFor, normalizeAddress, sessionDaysOf, teamEmailsOf } from './Config.ts'
import { deriveKeyBase64Url, randomCode6, randomId, readCookie, sha256Hex } from './Crypto.ts'
import type { Env } from './Env.ts'
import { attempt, bodyOf, guardHeaders, json, mustDecode, notFound, refuse } from './Http.ts'
import { Unavailable } from './Model.ts'

export interface HumanSession {
  readonly subjectId: string
  readonly email: string
  readonly name: string
}

const EmailRequestBody = Schema.Struct({ email: Schema.String })
const EmailVerifyBody = Schema.Struct({ email: Schema.String, code: Schema.String })
const CodeRow = Schema.Struct({ id: Schema.String, code_hash: Schema.String, expires_at: Schema.String })
const AttemptRow = Schema.Struct({ failures: Schema.Int, window_start: Schema.String })
const AccountRow = Schema.Struct({ id: Schema.String, email: Schema.String, name: Schema.String, enabled: Schema.Int })

const decodeCodeRows = mustDecode(Schema.decodeUnknownOption(Schema.Array(CodeRow)), 'auth_codes row')
const decodeAttemptRows = mustDecode(Schema.decodeUnknownOption(Schema.Array(AttemptRow)), 'auth_attempts row')

const isLoopbackHost = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]'

const isSecureOrigin = (url: URL): boolean => url.protocol === 'https:'

export const checkCsrf = (
  request: Request,
): Effect.Effect<void, ReturnType<typeof refuse> extends Effect.Effect<never, infer E> ? E : never> => {
  const csrf = request.headers.get(authCsrf.header)
  const origin = request.headers.get('origin')
  const expectedOrigin = new URL(request.url).origin
  if (csrf === authCsrf.value) return Effect.void
  if (origin !== null && origin === expectedOrigin) return Effect.void
  return refuse(403, 'cross_site')
}

const ensureAuthAccounts = Effect.fn('grambox.auth.ensureAccounts')(function* (env: Env) {
  const emails = teamEmailsOf(env)
  if (emails.length === 0) return
  const stmts = emails.flatMap((email) => [
    env.DB.prepare(
      `INSERT INTO auth_accounts (id, email, name, enabled, security_revision)
       VALUES (?1, ?2, ?3, 1, 'rev-1')
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, enabled = 1`,
    ).bind(email, email, displayNameFor(env, email)),
    env.DB.prepare(
      `INSERT INTO grambox_auth_credentials (credential_id, subject_id, revision, active)
       VALUES (?1, ?2, 'rev-1', 1)
       ON CONFLICT(credential_id) DO UPDATE SET active = 1`,
    ).bind(`email-otp:${email}`, email),
  ])
  yield* attempt(() => env.DB.batch(stmts))
})

const makePasskeyClaimsLayer = (db: D1Database) =>
  Layer.succeed(
    AppAuth.strategies.passkey.SessionClaims,
    AppAuth.strategies.passkey.SessionClaims.of({
      resolve: ({ subjectId }) =>
        Effect.tryPromise({
          try: () =>
            db.prepare('SELECT id, email, name, enabled FROM auth_accounts WHERE id = ?1').bind(subjectId).all(),
          catch: () => Passkey.PasskeyUnavailable.make({}),
        }).pipe(
          Effect.flatMap((res) => {
            const row = Schema.decodeUnknownOption(Schema.Array(AccountRow))(res.results)
            const acc = Option.isSome(row) ? row.value[0] : undefined
            if (acc === undefined || acc.enabled !== 1) return Effect.fail(Passkey.PasskeyUnavailable.make({}))
            return Schema.decodeUnknownEffect(AccountClaims)({ email: acc.email, name: acc.name }).pipe(
              Effect.mapError(() => Passkey.PasskeyUnavailable.make({})),
            )
          }),
        ),
    }),
  )

const passkeyActionEvidenceLayer = Layer.succeed(
  Passkey.PasskeyActionEvidence,
  Passkey.PasskeyActionEvidence.of({
    verify: ({ invocation, challenge }) =>
      Effect.gen(function* () {
        if (!('subjectId' in invocation) || invocation.subjectId !== challenge.revision.subjectId) {
          return yield* Passkey.PasskeyActionRequired.make({})
        }
        const now = yield* DateTime.now
        const credId = `email-otp:${invocation.subjectId}`
        const credentials = challenge.revision.credentials.some((item) => item.credentialId === credId)
          ? challenge.revision.credentials
          : [
              ...challenge.revision.credentials,
              { credentialId: credId, revision: Sessions.SecurityRevision.make('rev-1') },
            ]
        return {
          evidence: Sessions.AuthenticationEvidence.make({
            revision: {
              subjectId: challenge.revision.subjectId,
              securityRevision: challenge.revision.securityRevision,
              credentials,
            },
            flowId: Sessions.AuthenticationFlowId.make(String(challenge.flowId)),
            bindingDigest: challenge.bindingDigest,
            proofs: [
              {
                method: 'session',
                credentialId: credId,
                factors: ['possession'],
                userVerified: false,
                phishingResistant: false,
                verifiedAt: now,
              },
            ],
          }),
          requirement: authRequirement,
        }
      }),
  }),
)

const buildAuthRuntime = (env: Env, url: URL) =>
  Effect.gen(function* () {
    const reqKey = yield* attempt(() => deriveKeyBase64Url(env.SESSION_SECRET, 'request-binding'))
    const authSecret = Redacted.make(yield* attempt(() => deriveKeyBase64Url(env.SESSION_SECRET, 'auth-secret')))
    const secure = isSecureOrigin(url)
    // @effect-diagnostics-next-line unstableApiUsage:off -- pinned Effect D1 adapter at the Worker persistence boundary.
    const sql = D1Client.layer({
      // oxlint-disable-next-line typescript/no-unsafe-class-instance-assignment -- @cloudflare/workers-types declares D1Database separately in ambient index.d.ts and module index.ts.
      db: env.DB,
    })
    const database = databaseLayer.pipe(Layer.provide(sql))
    const persistence = AuthPersist.layer.pipe(
      Layer.provide(AuthPersist.Config.layer(authStorage)),
      Layer.provide(database),
      Layer.provide(sql),
    )
    const http = Http.make(AppAuth, {
      origin: url.origin,
      cookie: { name: sessionCookieName(secure), secure, sameSite: 'lax' },
      csrf: authCsrf,
    })
    const passkeyConfig = Passkey.PasskeyConfig.layer({
      id: url.hostname,
      name: env.TITLE || 'Grambox',
      origins: [url.origin],
      developmentLocalhost: isLoopbackHost(url.hostname),
    })
    const core = Layer.mergeAll(
      Auth.RequestBindingConfig.layer({
        lifetimeMillis: 1_800_000,
        generation: 1,
        keyring: { activeKeyId: 'k1', keys: [{ id: 'k1', material: Redacted.make(reqKey) }] },
      }),
      passkeyConfig,
      SimpleWebAuthnServer.layer.pipe(Layer.provide(passkeyConfig)),
      passkeyActionEvidenceLayer,
      WebCrypto.layer,
      Auth.AuthConfig.layer({ secret: authSecret }),
    )
    const sessionLayer = AppAuth.sessions.layer(sessionConfig.policy(AppAuth.sessions.moduleId))
    const dependencies = http.layer.pipe(
      Layer.provideMerge(AppAuth.layer),
      Layer.provideMerge(sessionLayer),
      Layer.provide(makePasskeyClaimsLayer(env.DB)),
      Layer.provideMerge(persistence),
      Layer.provideMerge(core),
    )
    return { http, dependencies, secure }
  })

const buildAuthContext = (env: Env, url: URL) =>
  Effect.gen(function* () {
    const rt = yield* buildAuthRuntime(env, url)
    return yield* Layer.build(rt.dependencies).pipe(Effect.mapError((cause) => new Unavailable({ cause })))
  })

export const verifyHumanSession = Effect.fn('grambox.auth.verifySession')(function* (request: Request, env: Env) {
  const url = new URL(request.url)
  const secure = isSecureOrigin(url)
  const raw = readCookie(request, sessionCookieName(secure))
  if (raw === undefined || raw === '') return undefined
  const allowed = new Set(teamEmailsOf(env))
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const ctx = yield* buildAuthContext(env, url)
      const api = yield* Effect.provide(AppAuth, ctx)
      return yield* api.verifySession(Redacted.make(raw)).pipe(
        Effect.map((session): HumanSession | undefined => {
          const email = session.claims.email.toLowerCase()
          if (!allowed.has(email)) return undefined
          return { subjectId: session.subjectId, email, name: session.claims.name }
        }),
        Effect.catch(() => Effect.succeed(undefined)),
      )
    }),
  )
})

export const requireHumanSession = Effect.fn('grambox.auth.requireSession')(function* (request: Request, env: Env) {
  const session = yield* verifyHumanSession(request, env)
  if (session === undefined) return yield* refuse(401, 'unauthorized')
  return session
})

const checkRateLimit = Effect.fn('grambox.auth.rateLimit')(function* (
  db: D1Database,
  bucket: string,
  maxAttempts: number,
  windowMinutes: number,
) {
  const now = yield* DateTime.now
  const nowIso = DateTime.formatIso(now)
  const cutoffIso = DateTime.formatIso(DateTime.subtract(now, { minutes: windowMinutes }))
  const res = yield* attempt(() =>
    db.prepare('SELECT failures, window_start FROM auth_attempts WHERE bucket = ?1 LIMIT 1').bind(bucket).all(),
  )
  const row = (yield* decodeAttemptRows(res.results))[0]
  if (row !== undefined && row.window_start >= cutoffIso) {
    if (row.failures >= maxAttempts) return yield* refuse(429, 'rate_limited')
    yield* attempt(() =>
      db.prepare('UPDATE auth_attempts SET failures = failures + 1 WHERE bucket = ?1').bind(bucket).run(),
    )
    return
  }
  yield* attempt(() =>
    db
      .prepare(
        `INSERT INTO auth_attempts (bucket, failures, window_start) VALUES (?1, 1, ?2)
         ON CONFLICT(bucket) DO UPDATE SET failures = 1, window_start = excluded.window_start`,
      )
      .bind(bucket, nowIso)
      .run(),
  )
})

const makeSessionCookie = (name: string, value: string, maxAgeSeconds: number, secure: boolean): string => {
  const parts = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`]
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

const establishEmailSession = Effect.fn('grambox.auth.establishEmailSession')(function* (
  env: Env,
  url: URL,
  email: string,
  name: string,
) {
  const now = yield* DateTime.now
  const flowId = Sessions.AuthenticationFlowId.make(randomId())
  const bindingHash = yield* attempt(() => sha256Hex(`email-otp:${email}:${flowId}`))
  const subjectId = AuthSchema.SubjectId.make(email)
  const credId = `email-otp:${email}`
  const evidence = Sessions.AuthenticationEvidence.make({
    revision: {
      subjectId,
      securityRevision: Sessions.SecurityRevision.make('rev-1'),
      credentials: [{ credentialId: credId, revision: Sessions.SecurityRevision.make('rev-1') }],
    },
    flowId,
    bindingDigest: AuthSchema.TokenDigest.make(bindingHash),
    proofs: [
      {
        method: 'email-otp',
        credentialId: credId,
        factors: ['possession'],
        userVerified: false,
        phishingResistant: false,
        verifiedAt: now,
      },
    ],
  })
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const ctx = yield* buildAuthContext(env, url)
      const prepared = yield* Effect.provide(
        Effect.flatMap(AppAuth.sessions.SessionStrategy, (strategy) =>
          strategy.prepareEstablish({ evidence, claims: { email, name }, requirement: authRequirement }),
        ),
        ctx,
      ).pipe(Effect.mapError((cause) => new Unavailable({ cause })))
      const result = yield* prepared.read.pipe(Effect.mapError((cause) => new Unavailable({ cause })))
      for (const cmd of result.credentialCommands) {
        if ('credential' in cmd && cmd.slot === 'session') return Redacted.value(cmd.credential)
      }
      return yield* Effect.fail(new Unavailable({ cause: 'session strategy did not emit session credential' }))
    }),
  )
})

const handleEmailRequest = Effect.fn('grambox.auth.emailRequest')(function* (request: Request, env: Env) {
  yield* checkCsrf(request)
  const body = yield* bodyOf(request, Schema.decodeUnknownOption(EmailRequestBody), 'invalid_email')
  const email = normalizeAddress(body.email)
  if (email === undefined) return yield* refuse(400, 'invalid_email')
  const ip = request.headers.get('cf-connecting-ip') ?? 'local'
  yield* checkRateLimit(env.DB, `otp-req:${ip}`, 12, 15)
  yield* checkRateLimit(env.DB, `otp-req:${email}`, 6, 15)
  if (!teamEmailsOf(env).includes(email)) return json({ ok: true })
  const code = randomCode6()
  const codeHash = yield* attempt(() => sha256Hex(`otp:${email}:${code}`))
  const now = yield* DateTime.now
  const nowIso = DateTime.formatIso(now)
  const expiresAt = DateTime.formatIso(DateTime.add(now, { minutes: 10 }))
  yield* attempt(() =>
    env.DB.prepare(
      'INSERT INTO auth_codes (id, email, code_hash, expires_at, used_at, created_at) VALUES (?1, ?2, ?3, ?4, NULL, ?5)',
    )
      .bind(randomId(), email, codeHash, expiresAt, nowIso)
      .run(),
  )
  const sender = env.SEND_EMAIL
  if (sender !== undefined) {
    yield* attempt(() =>
      sender.send({
        from: { email: env.AUTH_EMAIL_FROM, name: env.TITLE || 'Grambox' },
        to: email,
        subject: `${code} is your ${env.TITLE || 'Grambox'} sign-in code`,
        text: `Your ${env.TITLE || 'Grambox'} sign-in code is: ${code}\n\nThis code expires in 10 minutes.`,
      }),
    )
  }
  return json({ ok: true })
})

const handleEmailVerify = Effect.fn('grambox.auth.emailVerify')(function* (request: Request, env: Env) {
  yield* checkCsrf(request)
  const body = yield* bodyOf(request, Schema.decodeUnknownOption(EmailVerifyBody), 'invalid_code')
  const email = normalizeAddress(body.email)
  const code = body.code.trim().replaceAll(/\s+/gu, '')
  if (email === undefined || !/^\d{6}$/u.test(code)) return yield* refuse(400, 'invalid_code')
  yield* checkRateLimit(env.DB, `otp-ver:${email}`, 12, 15)
  if (!teamEmailsOf(env).includes(email)) return yield* refuse(401, 'invalid_code')
  const nowIso = DateTime.formatIso(yield* DateTime.now)
  const codeHash = yield* attempt(() => sha256Hex(`otp:${email}:${code}`))
  const res = yield* attempt(() =>
    env.DB.prepare(
      `SELECT id, code_hash, expires_at FROM auth_codes
       WHERE email = ?1 AND code_hash = ?2 AND used_at IS NULL AND expires_at > ?3
       ORDER BY expires_at DESC LIMIT 1`,
    )
      .bind(email, codeHash, nowIso)
      .all(),
  )
  const row = (yield* decodeCodeRows(res.results))[0]
  if (row === undefined) return yield* refuse(401, 'invalid_code')
  const mark = yield* attempt(() =>
    env.DB.prepare('UPDATE auth_codes SET used_at = ?2 WHERE id = ?1 AND used_at IS NULL').bind(row.id, nowIso).run(),
  )
  if ((mark.meta.changes ?? 0) !== 1) return yield* refuse(401, 'invalid_code')
  yield* ensureAuthAccounts(env)
  const url = new URL(request.url)
  const name = displayNameFor(env, email)
  const credential = yield* establishEmailSession(env, url, email, name)
  const secure = isSecureOrigin(url)
  const maxAge = sessionDaysOf(env) * 86_400
  const response = json({ ok: true, user: { email, name } })
  response.headers.append('set-cookie', makeSessionCookie(sessionCookieName(secure), credential, maxAge, secure))
  return response
})

const handleLogout = Effect.fn('grambox.auth.logout')(function* (request: Request, env: Env) {
  yield* checkCsrf(request)
  const url = new URL(request.url)
  const secure = isSecureOrigin(url)
  const cookieName = sessionCookieName(secure)
  const raw = readCookie(request, cookieName)
  if (raw !== undefined && raw !== '') {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const ctx = yield* buildAuthContext(env, url)
        const api = yield* Effect.provide(AppAuth, ctx)
        const verified = yield* api.verifySession(Redacted.make(raw)).pipe(Effect.option)
        if (Option.isSome(verified)) {
          yield* attempt(() =>
            env.DB.prepare('DELETE FROM grambox_auth_sessions WHERE session_id = ?1')
              .bind(verified.value.sessionId)
              .run(),
          )
        }
      }),
    ).pipe(Effect.ignore)
  }
  const response = json({ ok: true })
  response.headers.append('set-cookie', makeSessionCookie(cookieName, '', 0, secure))
  return response
})

const forwardToYieldedHttp = Effect.fn('grambox.auth.forwardYielded')(function* (request: Request, env: Env) {
  yield* ensureAuthAccounts(env)
  const url = new URL(request.url)
  const rt = yield* buildAuthRuntime(env, url)
  const webHandler = HttpRouter.toWebHandler(
    rt.http.routes().pipe(Layer.provide(rt.dependencies), Layer.provide(HttpServer.layerServices)),
    { disableLogger: true },
  )
  try {
    const res = yield* attempt(() => webHandler.handler(request))
    const headers = new Headers(res.headers)
    for (const [k, v] of Object.entries(guardHeaders)) headers.set(k, v)
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  } finally {
    yield* attempt(() => webHandler.dispose()).pipe(Effect.ignore)
  }
})

export const handleAuth = Effect.fn('grambox.auth.handle')(function* (request: Request, env: Env) {
  const url = new URL(request.url)
  const path = url.pathname
  if (path === '/api/auth/me' && request.method === 'GET') {
    const session = yield* verifyHumanSession(request, env)
    if (session === undefined) return json({ authenticated: false, csrfHeader: authCsrf.header })
    return json({
      authenticated: true,
      user: { email: session.email, name: session.name },
      csrfHeader: authCsrf.header,
    })
  }
  if (path === '/api/auth/email/request' && request.method === 'POST') return yield* handleEmailRequest(request, env)
  if (path === '/api/auth/email/verify' && request.method === 'POST') return yield* handleEmailVerify(request, env)
  if (path === '/api/auth/logout' && request.method === 'POST') return yield* handleLogout(request, env)
  if (path.startsWith('/api/auth/')) return yield* forwardToYieldedHttp(request, env)
  return notFound()
})
