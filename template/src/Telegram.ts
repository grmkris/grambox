/**
 * Typed Effect client for the Telegram Bot API with an injectable transport for deterministic testing.
 */
import { Effect, Option, Schema } from 'effect'
import { attempt, refuse } from './Http.ts'
import type { Refused, Unavailable } from './Model.ts'

export type TelegramTransport = (url: string, init?: RequestInit) => Promise<Response>

const defaultTransport: TelegramTransport = (url, init) => globalThis.fetch(url, init)

const TELEGRAM_API = 'https://api.telegram.org'

const EnvelopeSchema = Schema.Struct({
  ok: Schema.Boolean,
  result: Schema.optionalKey(Schema.Unknown),
  description: Schema.optionalKey(Schema.String),
  error_code: Schema.optionalKey(Schema.Number),
})

const BotMeSchema = Schema.Struct({
  id: Schema.Number,
  username: Schema.optionalKey(Schema.String),
  first_name: Schema.optionalKey(Schema.String),
})

const WebhookInfoSchema = Schema.Struct({
  url: Schema.String,
  pending_update_count: Schema.optionalKey(Schema.Number),
  last_error_date: Schema.optionalKey(Schema.Number),
  last_error_message: Schema.optionalKey(Schema.String),
})

const ForumTopicCreatedSchema = Schema.Struct({
  message_thread_id: Schema.Number,
  name: Schema.String,
  icon_color: Schema.optionalKey(Schema.Number),
})

const SentMessageSchema = Schema.Struct({
  message_id: Schema.Number,
  date: Schema.optionalKey(Schema.Number),
  message_thread_id: Schema.optionalKey(Schema.Number),
})

const FileMetaSchema = Schema.Struct({
  file_id: Schema.String,
  file_unique_id: Schema.String,
  file_size: Schema.optionalKey(Schema.Number),
  file_path: Schema.optionalKey(Schema.String),
})

const buildRequestInit = (body: Record<string, unknown> | FormData): RequestInit =>
  body instanceof FormData
    ? { method: 'POST', body }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }

const callTelegram = <A>(
  token: string,
  method: string,
  body: Record<string, unknown> | FormData,
  decode: (input: unknown) => Option.Option<A>,
  transport: TelegramTransport = defaultTransport,
): Effect.Effect<A, Refused | Unavailable> =>
  Effect.gen(function* () {
    if (token.trim() === '') return yield* refuse(503, 'telegram_not_configured', 'TELEGRAM_BOT_TOKEN is empty')
    const url = `${TELEGRAM_API}/bot${token}/${method}`
    const response = yield* attempt(() => transport(url, buildRequestInit(body)))
    const raw: unknown = yield* attempt(() => response.json())
    const env = Schema.decodeUnknownOption(EnvelopeSchema)(raw)
    if (Option.isNone(env)) return yield* refuse(502, 'telegram_bad_response', `Unexpected ${method} envelope`)
    if (!env.value.ok) {
      const code = env.value.error_code ?? response.status
      const desc = env.value.description ?? `Telegram ${method} failed`
      return yield* refuse(code >= 400 && code < 500 ? 400 : 502, 'telegram_api_error', desc)
    }
    const decoded = decode(env.value.result)
    if (Option.isNone(decoded)) {
      return yield* refuse(502, 'telegram_bad_response', `Unexpected ${method} result shape`)
    }
    return decoded.value
  })

const decodeBool = Schema.decodeUnknownOption(Schema.Boolean)

export const tgGetMe = (token: string, transport?: TelegramTransport) =>
  callTelegram(token, 'getMe', {}, Schema.decodeUnknownOption(BotMeSchema), transport)

export const tgGetWebhookInfo = (token: string, transport?: TelegramTransport) =>
  callTelegram(token, 'getWebhookInfo', {}, Schema.decodeUnknownOption(WebhookInfoSchema), transport)

export const tgSetWebhook = (
  token: string,
  input: {
    readonly url: string
    readonly secretToken: string
    readonly dropPendingUpdates?: boolean
  },
  transport?: TelegramTransport,
) =>
  callTelegram(
    token,
    'setWebhook',
    {
      url: input.url,
      secret_token: input.secretToken,
      allowed_updates: ['message', 'edited_message', 'message_reaction'],
      drop_pending_updates: input.dropPendingUpdates ?? false,
    },
    decodeBool,
    transport,
  )

export const tgCreateForumTopic = (
  token: string,
  input: { readonly chatId: string; readonly name: string; readonly iconColor?: number },
  transport?: TelegramTransport,
) =>
  callTelegram(
    token,
    'createForumTopic',
    {
      chat_id: input.chatId,
      name: input.name,
      ...(input.iconColor === undefined ? {} : { icon_color: input.iconColor }),
    },
    Schema.decodeUnknownOption(ForumTopicCreatedSchema),
    transport,
  )

export const tgEditForumTopic = (
  token: string,
  input: { readonly chatId: string; readonly threadId: number; readonly name: string },
  transport?: TelegramTransport,
) =>
  callTelegram(
    token,
    'editForumTopic',
    { chat_id: input.chatId, message_thread_id: input.threadId, name: input.name },
    decodeBool,
    transport,
  )

export const tgCloseForumTopic = (
  token: string,
  input: { readonly chatId: string; readonly threadId: number; readonly reopen?: boolean },
  transport?: TelegramTransport,
) =>
  callTelegram(
    token,
    input.reopen === true ? 'reopenForumTopic' : 'closeForumTopic',
    { chat_id: input.chatId, message_thread_id: input.threadId },
    decodeBool,
    transport,
  )

export interface TgSendTextInput {
  readonly chatId: string
  readonly threadId?: number
  readonly text: string
  readonly parseMode?: 'HTML' | 'MarkdownV2'
  readonly replyToMessageId?: number
  readonly disableNotification?: boolean
  readonly disableWebPagePreview?: boolean
}

export const tgSendMessage = (token: string, input: TgSendTextInput, transport?: TelegramTransport) =>
  callTelegram(
    token,
    'sendMessage',
    {
      chat_id: input.chatId,
      text: input.text,
      ...(input.threadId !== undefined && input.threadId > 0 ? { message_thread_id: input.threadId } : {}),
      ...(input.parseMode === undefined ? {} : { parse_mode: input.parseMode }),
      ...(input.replyToMessageId === undefined ? {} : { reply_parameters: { message_id: input.replyToMessageId } }),
      ...(input.disableNotification === true ? { disable_notification: true } : {}),
      ...(input.disableWebPagePreview === true ? { link_preview_options: { is_disabled: true } } : {}),
    },
    Schema.decodeUnknownOption(SentMessageSchema),
    transport,
  )

export interface TgSendMediaInput {
  readonly chatId: string
  readonly threadId?: number
  readonly kind: 'photo' | 'video' | 'audio' | 'document'
  readonly bytes: Uint8Array
  readonly fileName: string
  readonly mimeType: string
  readonly caption?: string
  readonly parseMode?: 'HTML' | 'MarkdownV2'
  readonly replyToMessageId?: number
}

const mediaMethod = (kind: TgSendMediaInput['kind']): { readonly method: string; readonly field: string } => {
  switch (kind) {
    case 'photo':
      return { method: 'sendPhoto', field: 'photo' }
    case 'video':
      return { method: 'sendVideo', field: 'video' }
    case 'audio':
      return { method: 'sendAudio', field: 'audio' }
    case 'document':
      return { method: 'sendDocument', field: 'document' }
  }
}

export const tgSendMedia = (token: string, input: TgSendMediaInput, transport?: TelegramTransport) => {
  const { method, field } = mediaMethod(input.kind)
  const form = new FormData()
  form.set('chat_id', input.chatId)
  if (input.threadId !== undefined && input.threadId > 0) form.set('message_thread_id', String(input.threadId))
  if (input.caption !== undefined && input.caption !== '') form.set('caption', input.caption)
  if (input.parseMode !== undefined) form.set('parse_mode', input.parseMode)
  if (input.replyToMessageId !== undefined) {
    form.set('reply_parameters', JSON.stringify({ message_id: input.replyToMessageId }))
  }
  const copy = new Uint8Array(input.bytes.byteLength)
  copy.set(input.bytes)
  form.set(field, new Blob([copy], { type: input.mimeType }), input.fileName)
  return callTelegram(token, method, form, Schema.decodeUnknownOption(SentMessageSchema), transport)
}

export const tgGetFile = (token: string, fileId: string, transport?: TelegramTransport) =>
  callTelegram(token, 'getFile', { file_id: fileId }, Schema.decodeUnknownOption(FileMetaSchema), transport)

export const tgDownloadFile = (
  token: string,
  filePath: string,
  transport: TelegramTransport = defaultTransport,
): Effect.Effect<Uint8Array, Refused | Unavailable> =>
  Effect.gen(function* () {
    const cleanPath = filePath.replace(/^\/+/u, '')
    const res = yield* attempt(() => transport(`${TELEGRAM_API}/file/bot${token}/${cleanPath}`, { method: 'GET' }))
    if (!res.ok) return yield* refuse(502, 'telegram_download_failed', `HTTP ${res.status}`)
    const buf = yield* attempt(() => res.arrayBuffer())
    return new Uint8Array(buf)
  })
