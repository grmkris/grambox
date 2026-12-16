/**
 * Grambox Cloudflare Worker entrypoint:
 * - `fetch`: Telegram webhook (`/webhook/telegram`), `@yielded/auth` OAuth 2.1 + Passkeys/OTP,
 *            `/api/notify` + `/api/*` REST API, `/mcp` Streamable HTTP MCP server, and Vite SPA assets
 * - `scheduled`: hourly cleanup of expired OTP codes/sessions/assertions + retry of pending R2 media mirrors
 */
import { DateTime, Effect } from 'effect'
import { handleApiRequest } from './Api.ts'
import { handleAuth } from './Auth.ts'
import type { Env } from './Env.ts'
import { attempt, escapeHtml, privately, problem, text } from './Http.ts'
import { handleMcpRequest } from './Mcp.ts'
import { handleOAuth, isOAuthPath } from './OAuth.ts'
import type { TelegramTransport } from './Telegram.ts'
import { handleTelegramWebhook, retryPendingMirrors } from './Webhook.ts'

const isReadMethod = (request: Request): boolean => request.method === 'GET' || request.method === 'HEAD'

const withPageTitle = Effect.fn('grambox.worker.title')(function* (response: Response, env: Env, method: string) {
  const ct = response.headers.get('content-type') ?? ''
  if (method === 'HEAD' || !ct.toLowerCase().includes('text/html')) return privately(response)
  const title = env.TITLE.trim() || 'Grambox'
  const html = (yield* attempt(() => response.text())).replace(
    /<title>[^<]*<\/title>/iu,
    `<title>${escapeHtml(title)}</title>`,
  )
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  return privately(new Response(html, { status: response.status, statusText: response.statusText, headers }))
})

const serveSpa = Effect.fn('grambox.worker.spa')(function* (request: Request, env: Env, url: URL) {
  if (!isReadMethod(request)) return text('Method not allowed.', 405)
  const assets = env.ASSETS
  if (assets === undefined) {
    return privately(text('Grambox UI bundle is not attached. Run `bun run build:web` before deploying.', 200))
  }
  const direct = yield* attempt(() => assets.fetch(request))
  if (direct.status !== 404 || url.pathname.includes('.')) return yield* withPageTitle(direct, env, request.method)
  const indexUrl = new URL('/index.html', url.origin)
  const fallback = yield* attempt(() => assets.fetch(new Request(indexUrl, { method: request.method })))
  return yield* withPageTitle(fallback, env, request.method)
})

export const routeRequest = Effect.fn('grambox.worker.route')(function* (
  request: Request,
  env: Env,
  options: {
    readonly scheduleBackground?: (effect: Effect.Effect<void>) => void
    readonly transport?: TelegramTransport
  } = {},
) {
  const url = new URL(request.url)
  const path = url.pathname
  if (path === '/webhook/telegram') {
    return yield* handleTelegramWebhook(request, env, options.scheduleBackground, options.transport)
  }
  if (isOAuthPath(path)) return yield* handleOAuth(request, env)
  if (path === '/mcp') return yield* handleMcpRequest(request, env, options.transport)
  if (path.startsWith('/api/auth/')) return privately(yield* handleAuth(request, env))
  if (path.startsWith('/api/')) return privately(yield* handleApiRequest(request, env, url, options.transport))
  return yield* serveSpa(request, env, url)
})

const sweep = Effect.fn('grambox.worker.sweep')(function* (env: Env, transport?: TelegramTransport) {
  const now = yield* DateTime.now
  const nowMs = DateTime.toEpochMillis(now)
  const nowIso = DateTime.formatIso(now)
  const cutoffIso = DateTime.formatIso(DateTime.subtract(now, { hours: 24 }))
  yield* attempt(() =>
    env.DB.batch([
      env.DB.prepare('DELETE FROM auth_codes WHERE expires_at < ?1 OR used_at IS NOT NULL').bind(nowIso),
      env.DB.prepare('DELETE FROM auth_attempts WHERE window_start < ?1').bind(cutoffIso),
      env.DB.prepare('DELETE FROM oauth_assertions WHERE expires_at < ?1').bind(nowMs),
      env.DB.prepare('DELETE FROM grambox_auth_sessions WHERE expires_at < ?1').bind(nowMs),
      env.DB.prepare('DELETE FROM grambox_auth_pending WHERE expires_at < ?1').bind(nowMs),
      env.DB.prepare('DELETE FROM grambox_auth_passkeyFlows WHERE expires_at < ?1').bind(nowMs),
    ]),
  )
  yield* retryPendingMirrors(env, transport).pipe(Effect.ignore)
})

export const handleFetch = (
  request: Request,
  env: Env,
  options: {
    readonly scheduleBackground?: (effect: Effect.Effect<void>) => void
    readonly transport?: TelegramTransport
  } = {},
): Promise<Response> =>
  Effect.runPromise(
    routeRequest(request, env, options).pipe(
      Effect.catchTag('Refused', (failure) => Effect.succeed(problem(failure))),
      Effect.catchTag('Unavailable', (failure) =>
        Effect.logError('grambox unavailable', failure.cause).pipe(Effect.as(text('Internal error.', 500))),
      ),
    ),
  )

export default {
  fetch: (request, env, ctx) =>
    handleFetch(request, env, {
      scheduleBackground: (effect) => {
        ctx.waitUntil(Effect.runPromise(effect))
      },
    }),
  scheduled: (_controller, env, ctx) => {
    ctx.waitUntil(
      Effect.runPromise(
        sweep(env).pipe(
          Effect.catchTag('Unavailable', (failure) => Effect.logError('grambox sweep failed', failure.cause)),
        ),
      ),
    )
  },
} satisfies ExportedHandler<Env>
