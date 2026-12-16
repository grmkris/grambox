/**
 * Idempotent outbound Telegram delivery shared by `POST /api/notify` and MCP `tg_post_message`.
 * Enforces topic scoping, hourly rate limits, `operationId` replay/conflict protection,
 * R2 mirroring of outbound media, and D1 archival with invisible `meta_json` cross-app bookmarks.
 */
import { DateTime, Effect, Schema } from 'effect'
import { writeBlob } from './Blobs.ts'
import { maxPostsPerHourOf } from './Config.ts'
import { randomId, sha256Hex } from './Crypto.ts'
import type { Env } from './Env.ts'
import { attempt, mustDecode, refuse } from './Http.ts'
import { findTopicBySlug, isTopicAllowed, messageIdFor, resolvePrimaryChatId } from './Store.ts'
import { type TelegramTransport, tgSendMedia, tgSendMessage } from './Telegram.ts'

export interface OutboundMediaInput {
  readonly kind: 'photo' | 'video' | 'audio' | 'document'
  readonly bytes: Uint8Array
  readonly fileName: string
  readonly mimeType: string
}

export interface SendToTopicInput {
  readonly operationId: string
  readonly source: 'notify' | 'mcp' | 'ui'
  readonly senderName: string
  readonly topic: string
  readonly text: string
  readonly parseMode?: 'HTML' | 'MarkdownV2'
  readonly replyToMessageId?: number
  readonly disableNotification?: boolean
  readonly disableWebPagePreview?: boolean
  readonly meta?: Readonly<Record<string, unknown>>
  readonly media?: OutboundMediaInput
  readonly allowedTopics?: ReadonlyArray<string>
}

const LedgerRow = Schema.Struct({
  operation_id: Schema.String,
  payload_hash: Schema.String,
  status: Schema.Literals(['sent', 'failed']),
  chat_id: Schema.String,
  thread_id: Schema.Int,
  telegram_message_id: Schema.NullOr(Schema.Int),
  message_id: Schema.NullOr(Schema.String),
  error_text: Schema.String,
})
const CountRow = Schema.Struct({ count: Schema.Int })

const decodeLedger = mustDecode(Schema.decodeUnknownOption(Schema.Array(LedgerRow)), 'send_ledger row')
const decodeCount = mustDecode(Schema.decodeUnknownOption(Schema.Array(CountRow)), 'send_ledger count')

const checkRateLimit = Effect.fn('grambox.send.rateLimit')(function* (env: Env) {
  const cutoffIso = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { hours: 1 }))
  const res = yield* attempt(() =>
    env.DB.prepare("SELECT COUNT(*) AS count FROM send_ledger WHERE status = 'sent' AND created_at >= ?1")
      .bind(cutoffIso)
      .all(),
  )
  const count = (yield* decodeCount(res.results))[0]?.count ?? 0
  if (count >= maxPostsPerHourOf(env)) return yield* refuse(429, 'send_rate_limited')
})

const checkLedger = Effect.fn('grambox.send.checkLedger')(function* (
  db: D1Database,
  opId: string,
  payloadHash: string,
  topicSlug: string,
) {
  const res = yield* attempt(() =>
    db
      .prepare(
        `SELECT operation_id, payload_hash, status, chat_id, thread_id, telegram_message_id, message_id, error_text
         FROM send_ledger WHERE operation_id = ?1 LIMIT 1`,
      )
      .bind(opId)
      .all(),
  )
  const prior = (yield* decodeLedger(res.results))[0]
  if (prior === undefined) return undefined
  if (prior.payload_hash !== payloadHash) {
    return yield* refuse(409, 'operation_conflict', 'operationId already used with a different payload')
  }
  return {
    status: prior.status,
    replayed: true,
    chatId: prior.chat_id,
    threadId: prior.thread_id,
    topicSlug,
    telegramMessageId: prior.telegram_message_id,
    messageId: prior.message_id,
  }
})

const dispatchTelegram = (
  env: Env,
  chatId: string,
  threadId: number,
  cleanText: string,
  input: SendToTopicInput,
  transport?: TelegramTransport,
) => {
  const media = input.media
  if (media !== undefined) {
    return tgSendMedia(
      env.TELEGRAM_BOT_TOKEN,
      {
        chatId,
        threadId,
        kind: media.kind,
        bytes: media.bytes,
        fileName: media.fileName,
        mimeType: media.mimeType,
        ...(cleanText === '' ? {} : { caption: cleanText }),
        ...(input.parseMode === undefined ? {} : { parseMode: input.parseMode }),
        ...(input.replyToMessageId === undefined ? {} : { replyToMessageId: input.replyToMessageId }),
      },
      transport,
    )
  }
  return tgSendMessage(
    env.TELEGRAM_BOT_TOKEN,
    {
      chatId,
      threadId,
      text: cleanText,
      ...(input.parseMode === undefined ? {} : { parseMode: input.parseMode }),
      ...(input.replyToMessageId === undefined ? {} : { replyToMessageId: input.replyToMessageId }),
      ...(input.disableNotification === undefined ? {} : { disableNotification: input.disableNotification }),
      ...(input.disableWebPagePreview === undefined ? {} : { disableWebPagePreview: input.disableWebPagePreview }),
    },
    transport,
  )
}

const archiveSentMedia = Effect.fn('grambox.send.archiveMedia')(function* (
  env: Env,
  msgId: string,
  media: OutboundMediaInput,
  nowIso: string,
) {
  const stored = yield* writeBlob(env, media.bytes, media.mimeType)
  yield* attempt(() =>
    env.DB.prepare(
      `INSERT INTO attachments (
         id, message_id, file_unique_id, telegram_file_id, kind, mime_type, file_name,
         size_bytes, duration_sec, width, height, blob_sha256, mirror_status, mirror_error, created_at, updated_at
       ) VALUES (?1, ?2, ?3, '', ?4, ?5, ?6, ?7, NULL, NULL, NULL, ?8, 'ready', '', ?9, ?9)`,
    )
      .bind(
        `att_${randomId()}`,
        msgId,
        `out_${stored.sha256.slice(0, 24)}`,
        media.kind,
        media.mimeType,
        media.fileName,
        stored.sizeBytes,
        stored.sha256,
        nowIso,
      )
      .run(),
  )
})

const archiveSentRecord = Effect.fn('grambox.send.archiveRecord')(function* (
  env: Env,
  params: {
    readonly opId: string
    readonly payloadHash: string
    readonly chatId: string
    readonly threadId: number
    readonly topicSlug: string
    readonly telegramMessageId: number
    readonly cleanText: string
    readonly input: SendToTopicInput
  },
) {
  const nowIso = DateTime.formatIso(yield* DateTime.now)
  const msgId = messageIdFor(params.chatId, params.telegramMessageId)
  const metaJson = JSON.stringify(params.input.meta ?? {})
  const hasMedia = params.input.media !== undefined
  yield* attempt(() =>
    env.DB.batch([
      env.DB.prepare(
        `INSERT INTO messages (
           id, chat_id, telegram_message_id, thread_id, topic_slug, reply_to_message_id,
           sender_user_id, sender_name, direction, kind, text, caption, entities_json,
           meta_json, status, status_note, edited_at, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'bot', ?7, 'out', ?8, ?9, ?10, '[]', ?11, 'addressed', '', NULL, ?12)
         ON CONFLICT(chat_id, telegram_message_id) DO UPDATE SET meta_json = excluded.meta_json`,
      ).bind(
        msgId,
        params.chatId,
        params.telegramMessageId,
        params.threadId,
        params.topicSlug,
        params.input.replyToMessageId ?? null,
        params.input.senderName,
        params.input.media?.kind ?? 'text',
        hasMedia ? '' : params.cleanText,
        hasMedia ? params.cleanText : '',
        metaJson,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO send_ledger (
           operation_id, payload_hash, source, status, chat_id, thread_id,
           telegram_message_id, message_id, error_text, created_at
         ) VALUES (?1, ?2, ?3, 'sent', ?4, ?5, ?6, ?7, '', ?8)`,
      ).bind(
        params.opId,
        params.payloadHash,
        params.input.source,
        params.chatId,
        params.threadId,
        params.telegramMessageId,
        msgId,
        nowIso,
      ),
    ]),
  )
  if (params.input.media !== undefined) {
    yield* archiveSentMedia(env, msgId, params.input.media, nowIso)
  }
  return msgId
})

export const sendToTopic = Effect.fn('grambox.send.toTopic')(function* (
  env: Env,
  input: SendToTopicInput,
  transport?: TelegramTransport,
) {
  const opId = input.operationId.trim()
  if (opId === '' || opId.length > 128) return yield* refuse(400, 'invalid_operation_id')
  const topicSlug = input.topic.trim().toLowerCase() || 'general'
  if (!isTopicAllowed(topicSlug, input.allowedTopics)) return yield* refuse(403, 'topic_forbidden')
  const cleanText = input.text.trim()
  if (cleanText === '' && input.media === undefined) return yield* refuse(400, 'empty_message')

  const payloadHash = yield* attempt(() =>
    sha256Hex(
      JSON.stringify({
        topic: topicSlug,
        text: cleanText,
        parseMode: input.parseMode ?? null,
        replyToMessageId: input.replyToMessageId ?? null,
        meta: input.meta ?? {},
        mediaName: input.media?.fileName ?? null,
        mediaBytes: input.media?.bytes.byteLength ?? 0,
      }),
    ),
  )

  const replay = yield* checkLedger(env.DB, opId, payloadHash, topicSlug)
  if (replay !== undefined) return replay

  yield* checkRateLimit(env)
  const chatId = yield* resolvePrimaryChatId(env)
  if (chatId === '') return yield* refuse(400, 'chat_not_configured', 'Run bun run tg:setup first')
  const topicRow = topicSlug === 'general' ? undefined : yield* findTopicBySlug(env.DB, chatId, topicSlug)
  if (topicSlug !== 'general' && topicRow === undefined) {
    return yield* refuse(404, 'topic_not_found', `Unknown topic "${topicSlug}"`)
  }
  const threadId = topicRow?.thread_id ?? 0
  const sent = yield* dispatchTelegram(env, chatId, threadId, cleanText, input, transport)
  const msgId = yield* archiveSentRecord(env, {
    opId,
    payloadHash,
    chatId,
    threadId,
    topicSlug,
    telegramMessageId: sent.message_id,
    cleanText,
    input,
  })
  return {
    status: 'sent' as const,
    replayed: false,
    chatId,
    threadId,
    topicSlug,
    telegramMessageId: sent.message_id,
    messageId: msgId,
  }
})
