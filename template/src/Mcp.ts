/**
 * Stateless Streamable HTTP JSON-RPC 2.0 MCP endpoint at `/mcp`,
 * protected strictly by `@yielded/auth` OAuth 2.1 Bearer tokens with RFC 9728 challenges.
 */
import { Effect, Option, Schema } from 'effect'
import type { Env } from './Env.ts'
import { guardHeaders, json } from './Http.ts'
import { mcpTools } from './McpTools.ts'
import type { Refused, Unavailable } from './Model.ts'
import { type VerifiedMcpPrincipal, verifyMcpBearer, wwwAuthenticateHeader } from './OAuth.ts'
import type { TelegramTransport } from './Telegram.ts'

const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const FALLBACK_VERSION = '2025-06-18'

const IdSchema = Schema.Union([Schema.String, Schema.Number])
type RpcId = typeof IdSchema.Type

const RpcMessageSchema = Schema.Struct({
  jsonrpc: Schema.Literal('2.0'),
  id: Schema.optionalKey(IdSchema),
  method: Schema.String,
  params: Schema.optionalKey(Schema.Unknown),
})
const InitParamsSchema = Schema.Struct({ protocolVersion: Schema.String })
const CallParamsSchema = Schema.Struct({ name: Schema.String, arguments: Schema.optionalKey(Schema.Unknown) })

const decodeRpc = Schema.decodeUnknownOption(RpcMessageSchema)
const decodeInit = Schema.decodeUnknownOption(InitParamsSchema)
const decodeCall = Schema.decodeUnknownOption(CallParamsSchema)

const rpcOk = (id: RpcId, value: unknown): Response => json({ jsonrpc: '2.0', id, result: value })
const rpcError = (id: RpcId | null, code: number, message: string, status = 200): Response =>
  json({ jsonrpc: '2.0', id, error: { code, message } }, status)

const serverInstructions =
  'Grambox provides archived Telegram HQ topics, messages, FTS5 search, R2-mirrored voice/photo/video attachments, ' +
  'and idempotent posting. Every call is scoped by OAuth 2.1 capabilities (tg:read, tg:post, tg:admin) and allowed topics. ' +
  'Use tg_get_attachment to inspect photos or listen to voice notes directly; pass a unique operationId to tg_post_message.'

const initPayload = (params: unknown) => {
  const requested = Option.getOrUndefined(decodeInit(params))?.protocolVersion ?? ''
  return {
    protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : FALLBACK_VERSION,
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: 'grambox', title: 'Grambox Telegram HQ', version: '0.1.0' },
    instructions: serverInstructions,
  }
}

const listedTools = () => ({
  tools: mcpTools.map(({ name, title, description, inputSchema, annotations }) => ({
    name,
    title,
    description,
    inputSchema,
    annotations: { title, ...annotations },
  })),
})

const executeToolCall = (
  env: Env,
  principal: VerifiedMcpPrincipal,
  params: unknown,
  origin: string,
  transport?: TelegramTransport,
): Effect.Effect<unknown, Unavailable> => {
  const asked = Option.getOrUndefined(decodeCall(params))
  const tool = mcpTools.find((candidate) => candidate.name === asked?.name)
  if (asked === undefined || tool === undefined) {
    return Effect.succeed({ content: [{ type: 'text', text: 'Unknown tool.' }], isError: true })
  }
  return tool.run(env, principal, asked.arguments ?? {}, origin, transport).pipe(
    Effect.map((content) => ({ content, isError: false })),
    Effect.catchTag('Refused', (refusal: Refused) =>
      Effect.succeed({
        content: [
          {
            type: 'text',
            text: `${refusal.error}${refusal.detail === undefined ? '' : `: ${refusal.detail}`}`,
          },
        ],
        isError: true,
      }),
    ),
  )
}

export const handleMcpRequest = Effect.fn('grambox.mcp.handle')(function* (
  request: Request,
  env: Env,
  transport?: TelegramTransport,
) {
  const origin = new URL(request.url).origin
  const principal = yield* verifyMcpBearer(request, env)
  if (principal === undefined) {
    const hasAuth = request.headers.get('authorization') !== null
    return new Response(JSON.stringify({ error: 'unauthorized' }), {
      status: 401,
      headers: {
        ...guardHeaders,
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'www-authenticate': wwwAuthenticateHeader(origin, hasAuth ? 'invalid_token' : undefined),
      },
    })
  }
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { ...guardHeaders, allow: 'POST' } })
  }
  const body: unknown = yield* Effect.orElseSucceed(
    Effect.tryPromise((): Promise<unknown> => request.json()),
    () => undefined,
  )
  const msg = Option.getOrUndefined(decodeRpc(body))
  if (msg === undefined) return rpcError(null, -32_600, 'Invalid JSON-RPC request', 400)
  if (msg.id === undefined) return new Response(null, { status: 202, headers: guardHeaders })
  if (msg.method === 'initialize') return rpcOk(msg.id, initPayload(msg.params))
  if (msg.method === 'ping') return rpcOk(msg.id, {})
  if (msg.method === 'tools/list') return rpcOk(msg.id, listedTools())
  if (msg.method === 'tools/call') {
    return rpcOk(msg.id, yield* executeToolCall(env, principal, msg.params, origin, transport))
  }
  return rpcError(msg.id, -32_601, `Method not found: ${msg.method}`)
})
