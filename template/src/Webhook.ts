/**
 * Passive Telegram webhook ingestion & eager R2 media mirroring (`ctx.waitUntil`).
 * Strictly verifies `X-Telegram-Bot-Api-Secret-Token`, enforces chat/user allowlists,
 * never auto-replies to Telegram messages, and deduplicates mirrored media by `file_unique_id`.
 */
import { DateTime, Effect, Option, Result, Schema } from 'effect'
import { writeBlob } from './Blobs.ts'
import { allowedUserIdsOf, maxMirrorBytesOf, slugifyTopic } from './Config.ts'
import { randomId, timingSafeEqual } from './Crypto.ts'
import type { Env } from './Env.ts'
import { attempt, json, mustDecode, refuse } from './Http.ts'
import type { AttachmentKind } from './Model.ts'
import { findTopicByThreadId, messageIdFor, resolvePrimaryChatId, upsertChat, upsertTopic } from './Store.ts'
import { type TelegramTransport, tgDownloadFile, tgGetFile } from './Telegram.ts'

const TgUserSchema = Schema.Struct({
  id: Schema.Number,
  is_bot: Schema.optionalKey(Schema.Boolean),
  first_name: Schema.optionalKey(Schema.String),
  last_name: Schema.optionalKey(Schema.String),
  username: Schema.optionalKey(Schema.String),
})

const TgChatSchema = Schema.Struct({
  id: Schema.Number,
  type: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  is_forum: Schema.optionalKey(Schema.Boolean),
})

const TgFileBaseSchema = Schema.Struct({
  file_id: Schema.String,
  file_unique_id: Schema.String,
  file_size: Schema.optionalKey(Schema.Number),
  mime_type: Schema.optionalKey(Schema.String),
  file_name: Schema.optionalKey(Schema.String),
  duration: Schema.optionalKey(Schema.Number),
  width: Schema.optionalKey(Schema.Number),
  height: Schema.optionalKey(Schema.Number),
})

const TgMessageSchema = Schema.Struct({
  message_id: Schema.Number,
  message_thread_id: Schema.optionalKey(Schema.Number),
  date: Schema.optionalKey(Schema.Number),
  edit_date: Schema.optionalKey(Schema.Number),
  chat: TgChatSchema,
  from: Schema.optionalKey(TgUserSchema),
  text: Schema.optionalKey(Schema.String),
  caption: Schema.optionalKey(Schema.String),
  entities: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  caption_entities: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  reply_to_message: Schema.optionalKey(Schema.Struct({ message_id: Schema.Number })),
  forum_topic_created: Schema.optionalKey(
    Schema.Struct({ name: Schema.String, icon_color: Schema.optionalKey(Schema.Number) }),
  ),
  forum_topic_edited: Schema.optionalKey(Schema.Struct({ name: Schema.optionalKey(Schema.String) })),
  forum_topic_closed: Schema.optionalKey(Schema.Unknown),
  forum_topic_reopened: Schema.optionalKey(Schema.Unknown),
  voice: Schema.optionalKey(TgFileBaseSchema),
  audio: Schema.optionalKey(TgFileBaseSchema),
  video: Schema.optionalKey(TgFileBaseSchema),
  video_note: Schema.optionalKey(TgFileBaseSchema),
  document: Schema.optionalKey(TgFileBaseSchema),
  sticker: Schema.optionalKey(TgFileBaseSchema),
  photo: Schema.optionalKey(Schema.Array(TgFileBaseSchema)),
})

const TgUpdateSchema = Schema.Struct({
  update_id: Schema.Number,
  message: Schema.optionalKey(TgMessageSchema),
  edited_message: Schema.optionalKey(TgMessageSchema),
})

export type TgMessagePayload = typeof TgMessageSchema.Type

interface ExtractedAttachment {
  readonly kind: AttachmentKind
  readonly fileId: string
  readonly fileUniqueId: string
  readonly mimeType: string
  readonly fileName: string
  readonly sizeBytes: number
  readonly durationSec: number | null
  readonly width: number | null
  readonly height: number | null
}

const defaultMimeFor = (kind: AttachmentKind): string => {
  switch (kind) {
    case 'voice':
      return 'audio/ogg'
    case 'audio':
      return 'audio/mpeg'
    case 'photo':
      return 'image/jpeg'
    case 'video':
    case 'video_note':
      return 'video/mp4'
    case 'sticker':
      return 'image/webp'
    case 'document':
      return 'application/octet-stream'
  }
}

const defaultExtFor = (kind: AttachmentKind): string => {
  switch (kind) {
    case 'voice':
      return 'ogg'
    case 'audio':
      return 'mp3'
    case 'photo':
      return 'jpg'
    case 'video':
    case 'video_note':
      return 'mp4'
    case 'sticker':
      return 'webp'
    case 'document':
      return 'bin'
  }
}

const toAttachment = (kind: AttachmentKind, file: typeof TgFileBaseSchema.Type): ExtractedAttachment => ({
  kind,
  fileId: file.file_id,
  fileUniqueId: file.file_unique_id,
  mimeType: file.mime_type ?? defaultMimeFor(kind),
  fileName: file.file_name ?? `${kind}_${file.file_unique_id}.${defaultExtFor(kind)}`,
  sizeBytes: file.file_size ?? 0,
  durationSec: file.duration ?? null,
  width: file.width ?? null,
  height: file.height ?? null,
})

const extractAttachments = (msg: TgMessagePayload): ReadonlyArray<ExtractedAttachment> => {
  const out: ExtractedAttachment[] = []
  if (msg.voice !== undefined) out.push(toAttachment('voice', msg.voice))
  if (msg.audio !== undefined) out.push(toAttachment('audio', msg.audio))
  if (msg.video !== undefined) out.push(toAttachment('video', msg.video))
  if (msg.video_note !== undefined) out.push(toAttachment('video_note', msg.video_note))
  if (msg.document !== undefined) out.push(toAttachment('document', msg.document))
  if (msg.sticker !== undefined) out.push(toAttachment('sticker', msg.sticker))
  if (msg.photo !== undefined && msg.photo.length > 0) {
    const largest = msg.photo.reduce((best, cur) => ((cur.file_size ?? 0) >= (best.file_size ?? 0) ? cur : best))
    out.push(toAttachment('photo', largest))
  }
  return out
}

const senderNameOf = (user: typeof TgUserSchema.Type | undefined): string => {
  if (user === undefined) return 'Unknown'
  const full = [user.first_name ?? '', user.last_name ?? '']
    .filter((p) => p !== '')
    .join(' ')
    .trim()
  if (full !== '') return full
  if (user.username !== undefined && user.username !== '') return `@${user.username}`
  return String(user.id)
}

const messageKindOf = (msg: TgMessagePayload, attachments: ReadonlyArray<ExtractedAttachment>): string => {
  if (attachments[0] !== undefined) return attachments[0].kind
  if (msg.forum_topic_created !== undefined) return 'topic_created'
  if (msg.forum_topic_edited !== undefined) return 'topic_edited'
  if (msg.forum_topic_closed !== undefined) return 'topic_closed'
  if (msg.forum_topic_reopened !== undefined) return 'topic_reopened'
  return 'text'
}

const PendingMirrorRow = Schema.Struct({
  id: Schema.String,
  file_unique_id: Schema.String,
  telegram_file_id: Schema.String,
  mime_type: Schema.String,
  size_bytes: Schema.Int,
})
const decodePending = mustDecode(Schema.decodeUnknownOption(Schema.Array(PendingMirrorRow)), 'pending attachment row')

const ExistingShaRow = Schema.Struct({ blob_sha256: Schema.String, size_bytes: Schema.Int })
const decodeExistingSha = mustDecode(Schema.decodeUnknownOption(Schema.Array(ExistingShaRow)), 'existing sha row')

const mirrorAttachmentById = Effect.fn('grambox.webhook.mirrorAttachment')(function* (
  env: Env,
  attachmentId: string,
  transport?: TelegramTransport,
) {
  const res = yield* attempt(() =>
    env.DB.prepare(
      `SELECT id, file_unique_id, telegram_file_id, mime_type, size_bytes
       FROM attachments WHERE id = ?1 LIMIT 1`,
    )
      .bind(attachmentId)
      .all(),
  )
  const row = (yield* decodePending(res.results))[0]
  if (row === undefined) return
  const nowIso = DateTime.formatIso(yield* DateTime.now)
  const maxBytes = maxMirrorBytesOf(env)

  const dupRes = yield* attempt(() =>
    env.DB.prepare(
      `SELECT blob_sha256, size_bytes FROM attachments
       WHERE file_unique_id = ?1 AND mirror_status = 'ready' AND blob_sha256 IS NOT NULL LIMIT 1`,
    )
      .bind(row.file_unique_id)
      .all(),
  )
  const dup = (yield* decodeExistingSha(dupRes.results))[0]
  if (dup !== undefined) {
    yield* attempt(() =>
      env.DB.prepare(
        `UPDATE attachments SET blob_sha256 = ?2, size_bytes = ?3, mirror_status = 'ready', mirror_error = '', updated_at = ?4
         WHERE id = ?1`,
      )
        .bind(row.id, dup.blob_sha256, dup.size_bytes, nowIso)
        .run(),
    )
    return
  }

  if (row.size_bytes > maxBytes) {
    yield* attempt(() =>
      env.DB.prepare(
        `UPDATE attachments SET mirror_status = 'too_large', mirror_error = ?2, updated_at = ?3 WHERE id = ?1`,
      )
        .bind(row.id, `Exceeds ${maxBytes} byte mirror limit`, nowIso)
        .run(),
    )
    return
  }

  const mirrored = yield* Effect.gen(function* () {
    const meta = yield* tgGetFile(env.TELEGRAM_BOT_TOKEN, row.telegram_file_id, transport)
    if ((meta.file_size ?? 0) > maxBytes) return yield* refuse(413, 'too_large', `File size exceeds ${maxBytes} bytes`)
    if (meta.file_path === undefined || meta.file_path === '') {
      return yield* refuse(502, 'missing_file_path', 'Telegram getFile omitted file_path')
    }
    const bytes = yield* tgDownloadFile(env.TELEGRAM_BOT_TOKEN, meta.file_path, transport)
    if (bytes.byteLength > maxBytes) {
      return yield* refuse(413, 'too_large', `Downloaded file exceeds ${maxBytes} bytes`)
    }
    return yield* writeBlob(env, bytes, row.mime_type)
  }).pipe(Effect.result)

  if (Result.isSuccess(mirrored)) {
    yield* attempt(() =>
      env.DB.prepare(
        `UPDATE attachments SET blob_sha256 = ?2, size_bytes = ?3, mirror_status = 'ready', mirror_error = '', updated_at = ?4
         WHERE id = ?1`,
      )
        .bind(row.id, mirrored.success.sha256, mirrored.success.sizeBytes, nowIso)
        .run(),
    )
    return
  }

  const err = mirrored.failure
  const isTooLarge = 'error' in err && err.error === 'too_large'
  const errMsg = 'error' in err ? (err.detail ?? err.error) : String(err.cause)
  yield* attempt(() =>
    env.DB.prepare(`UPDATE attachments SET mirror_status = ?2, mirror_error = ?3, updated_at = ?4 WHERE id = ?1`)
      .bind(row.id, isTooLarge ? 'too_large' : 'failed', errMsg.slice(0, 300), nowIso)
      .run(),
  )
})

const syncTopicFromServiceMessage = Effect.fn('grambox.webhook.syncTopic')(function* (
  db: D1Database,
  chatId: string,
  threadId: number,
  msg: TgMessagePayload,
) {
  if (msg.forum_topic_created !== undefined) {
    return yield* upsertTopic(db, {
      chatId,
      threadId,
      name: msg.forum_topic_created.name,
      iconColor: msg.forum_topic_created.icon_color ?? null,
      closed: false,
    })
  }
  const existing = yield* findTopicByThreadId(db, chatId, threadId)
  if (msg.forum_topic_edited?.name !== undefined) {
    return yield* upsertTopic(db, {
      chatId,
      threadId,
      slug: existing?.slug ?? slugifyTopic(msg.forum_topic_edited.name),
      name: msg.forum_topic_edited.name,
      closed: existing?.closed === 1,
    })
  }
  if (msg.forum_topic_closed !== undefined && existing !== undefined) {
    return yield* upsertTopic(db, {
      chatId,
      threadId,
      slug: existing.slug,
      name: existing.name,
      closed: true,
    })
  }
  if (msg.forum_topic_reopened !== undefined && existing !== undefined) {
    return yield* upsertTopic(db, {
      chatId,
      threadId,
      slug: existing.slug,
      name: existing.name,
      closed: false,
    })
  }
  if (existing !== undefined) return existing.slug
  const fallbackName = threadId === 0 ? 'General' : `Topic ${threadId}`
  const fallbackSlug = threadId === 0 ? 'general' : `topic-${threadId}`
  return yield* upsertTopic(db, { chatId, threadId, slug: fallbackSlug, name: fallbackName })
})

const upsertMember = Effect.fn('grambox.webhook.upsertMember')(function* (
  db: D1Database,
  user: typeof TgUserSchema.Type,
  nowIso: string,
) {
  yield* attempt(() =>
    db
      .prepare(
        `INSERT INTO members (telegram_user_id, username, first_name, last_name, display_name, is_bot, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(telegram_user_id) DO UPDATE SET
           username = excluded.username,
           first_name = excluded.first_name,
           last_name = excluded.last_name,
           display_name = excluded.display_name,
           updated_at = excluded.updated_at`,
      )
      .bind(
        String(user.id),
        user.username ?? '',
        user.first_name ?? '',
        user.last_name ?? '',
        senderNameOf(user),
        user.is_bot === true ? 1 : 0,
        nowIso,
      )
      .run(),
  )
})

const insertPendingAttachments = Effect.fn('grambox.webhook.insertAttachments')(function* (
  env: Env,
  messageId: string,
  attachments: ReadonlyArray<ExtractedAttachment>,
  nowIso: string,
) {
  const createdAttachmentIds: string[] = []
  const maxBytes = maxMirrorBytesOf(env)
  for (const att of attachments) {
    const existing = yield* attempt(() =>
      env.DB.prepare('SELECT id FROM attachments WHERE message_id = ?1 AND file_unique_id = ?2 LIMIT 1')
        .bind(messageId, att.fileUniqueId)
        .first(),
    )
    if (existing !== null) continue
    const attId = `att_${randomId()}`
    const tooLarge = att.sizeBytes > maxBytes
    yield* attempt(() =>
      env.DB.prepare(
        `INSERT INTO attachments (
           id, message_id, file_unique_id, telegram_file_id, kind, mime_type, file_name,
           size_bytes, duration_sec, width, height, blob_sha256, mirror_status, mirror_error, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, NULL, ?12, ?13, ?14, ?14)`,
      )
        .bind(
          attId,
          messageId,
          att.fileUniqueId,
          att.fileId,
          att.kind,
          att.mimeType,
          att.fileName,
          att.sizeBytes,
          att.durationSec,
          att.width,
          att.height,
          tooLarge ? 'too_large' : 'pending',
          tooLarge ? `Exceeds ${maxBytes} byte limit` : '',
          nowIso,
        )
        .run(),
    )
    if (!tooLarge) createdAttachmentIds.push(attId)
  }
  return createdAttachmentIds
})

const isSenderAllowed = (env: Env, msg: TgMessagePayload): boolean => {
  const allowedUsers = allowedUserIdsOf(env)
  if (allowedUsers.size === 0 || msg.from === undefined || msg.from.is_bot === true) return true
  return allowedUsers.has(String(msg.from.id))
}

const resolveTimestamps = (now: DateTime.Utc, msg: TgMessagePayload, isEdit: boolean) => {
  const nowIso = DateTime.formatIso(now)
  const createdAt = msg.date === undefined ? nowIso : DateTime.formatIso(DateTime.makeUnsafe(msg.date * 1000))
  const editedAt =
    isEdit || msg.edit_date !== undefined
      ? DateTime.formatIso(msg.edit_date === undefined ? now : DateTime.makeUnsafe(msg.edit_date * 1000))
      : null
  return { nowIso, createdAt, editedAt }
}

const ingestTelegramMessage = Effect.fn('grambox.webhook.ingestMessage')(function* (
  env: Env,
  msg: TgMessagePayload,
  isEdit: boolean,
) {
  const chatId = String(msg.chat.id)
  const primaryChat = yield* resolvePrimaryChatId(env)
  if (primaryChat !== '' && chatId !== primaryChat) {
    return { accepted: false as const, reason: 'chat_not_allowed', attachmentIds: [] as ReadonlyArray<string> }
  }
  if (!isSenderAllowed(env, msg)) {
    return { accepted: false as const, reason: 'user_not_allowed', attachmentIds: [] as ReadonlyArray<string> }
  }

  const { nowIso, createdAt, editedAt } = resolveTimestamps(yield* DateTime.now, msg, isEdit)
  const senderId = msg.from === undefined ? '' : String(msg.from.id)

  yield* upsertChat(env.DB, {
    chatId,
    title: msg.chat.title ?? '',
    isForum: msg.chat.is_forum ?? true,
    isPrimary: primaryChat === '' || primaryChat === chatId,
  })
  if (msg.from !== undefined) yield* upsertMember(env.DB, msg.from, nowIso)

  const threadId = msg.message_thread_id ?? 0
  const topicSlug = yield* syncTopicFromServiceMessage(env.DB, chatId, threadId, msg)
  const attachments = extractAttachments(msg)
  const id = messageIdFor(chatId, msg.message_id)
  const direction = msg.from?.is_bot === true ? 'out' : 'in'
  const entitiesJson = JSON.stringify(msg.entities ?? msg.caption_entities ?? [])

  yield* attempt(() =>
    env.DB.prepare(
      `INSERT INTO messages (
         id, chat_id, telegram_message_id, thread_id, topic_slug, reply_to_message_id,
         sender_user_id, sender_name, direction, kind, text, caption, entities_json,
         meta_json, status, status_note, edited_at, created_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, '{}', ?14, '', ?15, ?16)
       ON CONFLICT(chat_id, telegram_message_id) DO UPDATE SET
         text = excluded.text,
         caption = excluded.caption,
         entities_json = excluded.entities_json,
         edited_at = COALESCE(excluded.edited_at, messages.edited_at)`,
    )
      .bind(
        id,
        chatId,
        msg.message_id,
        threadId,
        topicSlug,
        msg.reply_to_message?.message_id ?? null,
        senderId,
        senderNameOf(msg.from),
        direction,
        messageKindOf(msg, attachments),
        msg.text ?? '',
        msg.caption ?? '',
        entitiesJson,
        direction === 'out' ? 'addressed' : 'open',
        editedAt,
        createdAt,
      )
      .run(),
  )

  const createdAttachmentIds = yield* insertPendingAttachments(env, id, attachments, nowIso)
  return { accepted: true as const, messageId: id, topicSlug, attachmentIds: createdAttachmentIds }
})

export const retryPendingMirrors = Effect.fn('grambox.webhook.retryMirrors')(function* (
  env: Env,
  transport?: TelegramTransport,
) {
  const res = yield* attempt(() =>
    env.DB.prepare(
      `SELECT id, file_unique_id, telegram_file_id, mime_type, size_bytes
       FROM attachments
       WHERE mirror_status IN ('pending', 'failed')
       ORDER BY updated_at ASC
       LIMIT 20`,
    ).all(),
  )
  const rows = yield* decodePending(res.results)
  for (const row of rows) {
    yield* mirrorAttachmentById(env, row.id, transport).pipe(Effect.ignore)
  }
  return rows.length
})

export const handleTelegramWebhook = Effect.fn('grambox.webhook.handle')(function* (
  request: Request,
  env: Env,
  scheduleBackground?: (effect: Effect.Effect<void>) => void,
  transport?: TelegramTransport,
) {
  if (request.method !== 'POST') return yield* refuse(405, 'method_not_allowed')
  const expected = env.TELEGRAM_WEBHOOK_SECRET.trim()
  const provided = request.headers.get('x-telegram-bot-api-secret-token') ?? ''
  if (expected === '' || !timingSafeEqual(expected, provided)) {
    return yield* refuse(401, 'invalid_webhook_secret')
  }
  const raw: unknown = yield* Effect.orElseSucceed(
    Effect.tryPromise((): Promise<unknown> => request.json()),
    () => undefined,
  )
  const parsed = Schema.decodeUnknownOption(TgUpdateSchema)(raw)
  if (Option.isNone(parsed)) return json({ ok: true, ignored: true })
  const msg = parsed.value.message ?? parsed.value.edited_message
  if (msg === undefined) return json({ ok: true, ignored: true })
  const isEdit = parsed.value.edited_message !== undefined
  const outcome = yield* ingestTelegramMessage(env, msg, isEdit)
  if (outcome.accepted && outcome.attachmentIds.length > 0) {
    const mirrorAll = Effect.forEach(outcome.attachmentIds, (attId) =>
      mirrorAttachmentById(env, attId, transport).pipe(Effect.ignore),
    ).pipe(Effect.asVoid)
    if (scheduleBackground !== undefined) {
      scheduleBackground(mirrorAll)
    } else {
      yield* mirrorAll
    }
  }
  return json({ ok: true, accepted: outcome.accepted })
})
