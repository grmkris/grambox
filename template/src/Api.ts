/**
 * REST API for the Grambox Web UI (`/api/*`), R2 media streaming (`/api/attachments/:id` with Range support),
 * and cross-app idempotent notifications (`POST /api/notify`).
 */
import { Effect, Option, Schema } from 'effect'
import { checkCsrf, requireHumanSession } from './Auth.ts'
import { parseByteRange, readBlobObject } from './Blobs.ts'
import { decodeBase64Bytes } from './Crypto.ts'
import type { Env } from './Env.ts'
import { attempt, bodyOf, guardHeaders, json, notFound, refuse } from './Http.ts'
import { sendPayloadFields, type WebhookStatusView } from './Model.ts'
import { createNotifyToken, listNotifyTokens, revokeNotifyToken, verifyNotifyBearer } from './NotifyTokens.ts'
import { revokeOAuthGrant } from './OAuth.ts'
import { listOAuthGrants } from './OAuthStore.ts'
import { type OutboundMediaInput, sendToTopic } from './Send.ts'
import {
  getAttachmentById,
  listMessages,
  listTopics,
  resolvePrimaryChatId,
  searchMessages,
  updateMessageStatus,
} from './Store.ts'
import { type TelegramTransport, tgGetMe, tgGetWebhookInfo, tgSetWebhook } from './Telegram.ts'

const StatusPatchBody = Schema.Struct({
  messageIds: Schema.NonEmptyArray(Schema.String),
  status: Schema.Literals(['open', 'addressed']),
  note: Schema.optionalKey(Schema.String),
})

const CreateNotifyTokenBody = Schema.Struct({
  name: Schema.String,
  allowedTopics: Schema.optionalKey(Schema.Array(Schema.String)),
})

const NotifyJsonBody = Schema.Struct({
  dedupeKey: Schema.String,
  ...sendPayloadFields,
})

const parseNotifyMultipart = Effect.fn('grambox.api.notifyMultipart')(function* (request: Request) {
  const form = yield* attempt(() => request.formData())
  const str = (key: string): string => {
    const val = form.get(key)
    return typeof val === 'string' ? val : ''
  }
  const dedupeKey = str('dedupeKey').trim()
  const topic = str('topic').trim() || 'general'
  if (dedupeKey === '') return yield* refuse(400, 'invalid_dedupe_key')
  const metaRaw = str('meta').trim()
  let meta: Readonly<Record<string, unknown>> | undefined
  if (metaRaw !== '') {
    const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(
      metaRaw,
    )
    if (Option.isNone(parsed)) return yield* refuse(400, 'invalid_meta_json')
    meta = parsed.value
  }
  const fileEntry = form.get('file')
  let media: OutboundMediaInput | undefined
  if (fileEntry !== null && typeof fileEntry !== 'string') {
    const kindRaw = str('kind').trim() || 'document'
    const kind = Schema.decodeUnknownOption(Schema.Literals(['photo', 'video', 'audio', 'document']))(kindRaw)
    if (Option.isNone(kind)) return yield* refuse(400, 'invalid_media_kind')
    const buf = yield* attempt(() => fileEntry.arrayBuffer())
    media = {
      kind: kind.value,
      bytes: new Uint8Array(buf),
      fileName: fileEntry.name || `${kind.value}.bin`,
      mimeType: fileEntry.type || 'application/octet-stream',
    }
  }
  const parseModeRaw = str('parseMode').trim()
  const parseMode: 'HTML' | 'MarkdownV2' | undefined =
    parseModeRaw === 'HTML' ? 'HTML' : parseModeRaw === 'MarkdownV2' ? 'MarkdownV2' : undefined
  const replyRaw = Number.parseInt(str('replyToMessageId').trim(), 10)
  return {
    dedupeKey,
    topic,
    text: str('text'),
    parseMode,
    replyToMessageId: Number.isFinite(replyRaw) ? replyRaw : undefined,
    meta,
    media,
  }
})

const buildNotifySendInput = (params: {
  readonly dedupeKey: string
  readonly senderName: string
  readonly topic: string
  readonly text: string
  readonly allowedTopics: ReadonlyArray<string>
  readonly parseMode?: 'HTML' | 'MarkdownV2' | undefined
  readonly replyToMessageId?: number | undefined
  readonly disableNotification?: boolean | undefined
  readonly disableWebPagePreview?: boolean | undefined
  readonly meta?: Readonly<Record<string, unknown>> | undefined
  readonly media?: OutboundMediaInput | undefined
}) => ({
  operationId: `notify:${params.dedupeKey}`,
  source: 'notify' as const,
  senderName: params.senderName,
  topic: params.topic,
  text: params.text,
  allowedTopics: params.allowedTopics,
  ...(params.parseMode === undefined ? {} : { parseMode: params.parseMode }),
  ...(params.replyToMessageId === undefined ? {} : { replyToMessageId: params.replyToMessageId }),
  ...(params.disableNotification === undefined ? {} : { disableNotification: params.disableNotification }),
  ...(params.disableWebPagePreview === undefined ? {} : { disableWebPagePreview: params.disableWebPagePreview }),
  ...(params.meta === undefined ? {} : { meta: params.meta }),
  ...(params.media === undefined ? {} : { media: params.media }),
})

const handleNotifyJson = Effect.fn('grambox.api.notifyJson')(function* (
  request: Request,
  env: Env,
  token: { readonly name: string; readonly allowedTopics: ReadonlyArray<string> },
  transport?: TelegramTransport,
) {
  const body = yield* bodyOf(request, Schema.decodeUnknownOption(NotifyJsonBody), 'invalid_notify_body')
  let media: OutboundMediaInput | undefined
  if (body.media !== undefined) {
    const bytes = decodeBase64Bytes(body.media.base64)
    if (bytes === undefined || bytes.byteLength === 0) return yield* refuse(400, 'invalid_media_base64')
    media = {
      kind: body.media.kind,
      bytes,
      fileName: body.media.fileName,
      mimeType: body.media.mimeType,
    }
  }
  const sent = yield* sendToTopic(
    env,
    buildNotifySendInput({
      dedupeKey: body.dedupeKey,
      senderName: token.name,
      topic: body.topic,
      text: body.text ?? '',
      allowedTopics: token.allowedTopics,
      parseMode: body.parseMode,
      replyToMessageId: body.replyToMessageId,
      disableNotification: body.disableNotification,
      disableWebPagePreview: body.disableWebPagePreview,
      meta: body.meta,
      media,
    }),
    transport,
  )
  return json(sent, sent.replayed ? 200 : 201)
})

const handleNotifyPost = Effect.fn('grambox.api.notify')(function* (
  request: Request,
  env: Env,
  transport?: TelegramTransport,
) {
  const token = yield* verifyNotifyBearer(request, env)
  if (token === undefined) return yield* refuse(401, 'invalid_notify_token')
  const ct = (request.headers.get('content-type') ?? '').toLowerCase()
  if (!ct.includes('multipart/form-data')) return yield* handleNotifyJson(request, env, token, transport)
  const mp = yield* parseNotifyMultipart(request)
  const sent = yield* sendToTopic(
    env,
    buildNotifySendInput({
      dedupeKey: mp.dedupeKey,
      senderName: token.name,
      topic: mp.topic,
      text: mp.text,
      allowedTopics: token.allowedTopics,
      parseMode: mp.parseMode,
      replyToMessageId: mp.replyToMessageId,
      meta: mp.meta,
      media: mp.media,
    }),
    transport,
  )
  return json(sent, sent.replayed ? 200 : 201)
})

const handleAttachmentStream = Effect.fn('grambox.api.attachment')(function* (
  request: Request,
  env: Env,
  attachmentId: string,
) {
  const att = yield* getAttachmentById(env.DB, attachmentId)
  if (att === undefined) return notFound()
  if (att.mirrorStatus !== 'ready' || att.blobSha256 === null) {
    return yield* refuse(404, 'attachment_not_mirrored', att.mirrorStatus)
  }
  const range = parseByteRange(request.headers.get('range'), att.sizeBytes)
  const obj = yield* readBlobObject(
    env,
    att.blobSha256,
    range === undefined ? undefined : { offset: range.start, length: range.length },
  )
  if (obj === undefined) return notFound()
  const headers = new Headers({
    ...guardHeaders,
    'content-type': att.mimeType,
    'accept-ranges': 'bytes',
    'cache-control': 'private, max-age=3600',
    'content-disposition': `inline; filename="${att.fileName.replaceAll('"', '_')}"`,
  })
  if (range !== undefined) {
    headers.set('content-range', `bytes ${range.start}-${range.end}/${att.sizeBytes}`)
    headers.set('content-length', String(range.length))
    return new Response(obj.body, { status: 206, headers })
  }
  headers.set('content-length', String(obj.size))
  return new Response(obj.body, { status: 200, headers })
})

const handleWebhookStatus = Effect.fn('grambox.api.webhookStatus')(function* (env: Env, transport?: TelegramTransport) {
  const chatId = yield* resolvePrimaryChatId(env)
  const me = yield* tgGetMe(env.TELEGRAM_BOT_TOKEN, transport).pipe(Effect.option)
  const info = yield* tgGetWebhookInfo(env.TELEGRAM_BOT_TOKEN, transport).pipe(Effect.option)
  const view: WebhookStatusView = {
    botUsername: Option.isSome(me) ? (me.value.username ?? null) : null,
    botId: Option.isSome(me) ? me.value.id : null,
    chatId,
    webhookUrl: Option.isSome(info) ? info.value.url : '',
    pendingUpdateCount: Option.isSome(info) ? (info.value.pending_update_count ?? 0) : 0,
    lastErrorDate: Option.isSome(info) ? (info.value.last_error_date ?? null) : null,
    lastErrorMessage: Option.isSome(info) ? (info.value.last_error_message ?? null) : null,
    ok: Option.isSome(me) && Option.isSome(info) && info.value.url !== '',
  }
  return json(view)
})

const handleSyncWebhook = Effect.fn('grambox.api.syncWebhook')(function* (
  request: Request,
  env: Env,
  origin: string,
  transport?: TelegramTransport,
) {
  yield* checkCsrf(request)
  if (env.TELEGRAM_WEBHOOK_SECRET.trim() === '') return yield* refuse(400, 'missing_webhook_secret')
  const webhookUrl = `${origin}/webhook/telegram`
  yield* tgSetWebhook(env.TELEGRAM_BOT_TOKEN, { url: webhookUrl, secretToken: env.TELEGRAM_WEBHOOK_SECRET }, transport)
  return json({ ok: true, webhookUrl })
})

const handleMessagesGet = Effect.fn('grambox.api.messagesGet')(function* (env: Env, url: URL) {
  const q = (url.searchParams.get('q') ?? '').trim()
  const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '60', 10)
  const limit = Number.isFinite(limitRaw) ? limitRaw : 60
  if (q !== '') {
    return json({ messages: yield* searchMessages(env.DB, q, { limit }) })
  }
  const topic = url.searchParams.get('topic') ?? undefined
  const statusParam = url.searchParams.get('status')
  const status = statusParam === 'open' || statusParam === 'addressed' ? statusParam : undefined
  const hasMedia = url.searchParams.get('hasMedia') === '1' ? true : undefined
  return json({
    messages: yield* listMessages(env.DB, { topic, status, hasMedia, limit }),
  })
})

const handleOpsRoutes = Effect.fn('grambox.api.opsRoutes')(function* (
  request: Request,
  env: Env,
  url: URL,
  email: string,
  transport?: TelegramTransport,
) {
  const path = url.pathname
  if (path === '/api/webhook/status' && request.method === 'GET') return yield* handleWebhookStatus(env, transport)
  if (path === '/api/webhook/sync' && request.method === 'POST') {
    return yield* handleSyncWebhook(request, env, url.origin, transport)
  }
  if (path === '/api/notify-tokens' && request.method === 'GET') {
    return json({ tokens: yield* listNotifyTokens(env.DB) })
  }
  if (path === '/api/notify-tokens' && request.method === 'POST') {
    yield* checkCsrf(request)
    const body = yield* bodyOf(request, Schema.decodeUnknownOption(CreateNotifyTokenBody), 'invalid_token_body')
    return json(
      yield* createNotifyToken(env.DB, {
        name: body.name,
        allowedTopics: body.allowedTopics ?? ['*'],
        createdBy: email,
      }),
      201,
    )
  }
  if (path.startsWith('/api/notify-tokens/') && request.method === 'DELETE') {
    yield* checkCsrf(request)
    return json(yield* revokeNotifyToken(env.DB, decodeURIComponent(path.slice('/api/notify-tokens/'.length))))
  }
  if (path === '/api/oauth/grants' && request.method === 'GET') {
    return json({ grants: yield* listOAuthGrants(env.DB) })
  }
  if (path.startsWith('/api/oauth/grants/') && request.method === 'DELETE') {
    yield* checkCsrf(request)
    yield* revokeOAuthGrant(env, url.origin, decodeURIComponent(path.slice('/api/oauth/grants/'.length)))
    return json({ ok: true })
  }
  return notFound()
})

export const handleApiRequest = Effect.fn('grambox.api.handle')(function* (
  request: Request,
  env: Env,
  url: URL,
  transport?: TelegramTransport,
) {
  const path = url.pathname
  if (path === '/api/notify' && request.method === 'POST') {
    return yield* handleNotifyPost(request, env, transport)
  }

  const session = yield* requireHumanSession(request, env)
  if (path === '/api/me' && request.method === 'GET') {
    return json({
      user: { email: session.email, name: session.name },
      title: env.TITLE || 'Grambox',
      primaryChatId: yield* resolvePrimaryChatId(env),
      mcpUrl: `${url.origin}/mcp`,
      notifyUrl: `${url.origin}/api/notify`,
    })
  }
  if (path === '/api/topics' && request.method === 'GET') return json({ topics: yield* listTopics(env) })
  if (path === '/api/messages' && request.method === 'GET') return yield* handleMessagesGet(env, url)
  if (path === '/api/messages/status' && request.method === 'POST') {
    yield* checkCsrf(request)
    const body = yield* bodyOf(request, Schema.decodeUnknownOption(StatusPatchBody), 'invalid_status_body')
    return json(
      yield* updateMessageStatus(env.DB, {
        messageIds: body.messageIds,
        status: body.status,
        ...(body.note === undefined ? {} : { note: body.note }),
      }),
    )
  }
  if (path.startsWith('/api/attachments/') && request.method === 'GET') {
    return yield* handleAttachmentStream(request, env, decodeURIComponent(path.slice('/api/attachments/'.length)))
  }
  return yield* handleOpsRoutes(request, env, url, session.email, transport)
})
