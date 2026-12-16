/**
 * D1 query and mutation layer for Grambox chats, forum topics, members, archived messages,
 * FTS5 full-text search, and R2-mirrored attachments.
 */
import { DateTime, Effect, Option, Schema } from 'effect'
import { slugifyTopic } from './Config.ts'
import type { Env } from './Env.ts'
import { attempt, mustDecode, refuse } from './Http.ts'
import {
  AttachmentKindSchema,
  type AttachmentView,
  MessageDirectionSchema,
  MessageStatusSchema,
  type MessageView,
  MirrorStatusSchema,
  type TopicView,
} from './Model.ts'
import { parseSearchQuery } from './SearchQuery.ts'

const ChatRow = Schema.Struct({
  chat_id: Schema.String,
  title: Schema.String,
  is_forum: Schema.Int,
  is_primary: Schema.Int,
  allowed_user_ids_json: Schema.String,
})

const TopicAggRow = Schema.Struct({
  chat_id: Schema.String,
  thread_id: Schema.Int,
  slug: Schema.String,
  name: Schema.String,
  icon_color: Schema.NullOr(Schema.Int),
  closed: Schema.Int,
  message_count: Schema.Int,
  open_count: Schema.Int,
  last_message_at: Schema.NullOr(Schema.String),
})

const TopicSimpleRow = Schema.Struct({
  chat_id: Schema.String,
  thread_id: Schema.Int,
  slug: Schema.String,
  name: Schema.String,
  icon_color: Schema.NullOr(Schema.Int),
  closed: Schema.Int,
})

const MessageRow = Schema.Struct({
  id: Schema.String,
  chat_id: Schema.String,
  telegram_message_id: Schema.Int,
  thread_id: Schema.Int,
  topic_slug: Schema.String,
  reply_to_message_id: Schema.NullOr(Schema.Int),
  sender_user_id: Schema.String,
  sender_name: Schema.String,
  direction: MessageDirectionSchema,
  kind: Schema.String,
  text: Schema.String,
  caption: Schema.String,
  meta_json: Schema.String,
  status: MessageStatusSchema,
  status_note: Schema.String,
  edited_at: Schema.NullOr(Schema.String),
  created_at: Schema.String,
})

const AttachmentRow = Schema.Struct({
  id: Schema.String,
  message_id: Schema.String,
  file_unique_id: Schema.String,
  telegram_file_id: Schema.String,
  kind: AttachmentKindSchema,
  mime_type: Schema.String,
  file_name: Schema.String,
  size_bytes: Schema.Int,
  duration_sec: Schema.NullOr(Schema.Int),
  width: Schema.NullOr(Schema.Int),
  height: Schema.NullOr(Schema.Int),
  blob_sha256: Schema.NullOr(Schema.String),
  mirror_status: MirrorStatusSchema,
  mirror_error: Schema.String,
})

const decodeChats = mustDecode(Schema.decodeUnknownOption(Schema.Array(ChatRow)), 'chats row')
const decodeTopicsAgg = mustDecode(Schema.decodeUnknownOption(Schema.Array(TopicAggRow)), 'topics agg row')
const decodeTopicsSimple = mustDecode(Schema.decodeUnknownOption(Schema.Array(TopicSimpleRow)), 'topics row')
const decodeMessages = mustDecode(Schema.decodeUnknownOption(Schema.Array(MessageRow)), 'messages row')
const decodeAttachments = mustDecode(Schema.decodeUnknownOption(Schema.Array(AttachmentRow)), 'attachments row')

const MetaRecordJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))

export const messageIdFor = (chatId: string, telegramMessageId: number): string => `${chatId}:${telegramMessageId}`

export const isTopicAllowed = (slug: string, allowedTopics: ReadonlyArray<string> | undefined): boolean => {
  if (allowedTopics === undefined || allowedTopics.length === 0 || allowedTopics.includes('*')) return true
  return allowedTopics.includes(slug.toLowerCase())
}

const mapAttachment = (row: typeof AttachmentRow.Type): AttachmentView => ({
  id: row.id,
  messageId: row.message_id,
  fileUniqueId: row.file_unique_id,
  telegramFileId: row.telegram_file_id,
  kind: row.kind,
  mimeType: row.mime_type,
  fileName: row.file_name,
  sizeBytes: row.size_bytes,
  durationSec: row.duration_sec,
  width: row.width,
  height: row.height,
  blobSha256: row.blob_sha256,
  mirrorStatus: row.mirror_status,
  mirrorError: row.mirror_error,
  url: row.mirror_status === 'ready' && row.blob_sha256 !== null ? `/api/attachments/${row.id}` : null,
})

const hydrateMessages = Effect.fn('grambox.store.hydrateMessages')(function* (
  db: D1Database,
  rows: ReadonlyArray<typeof MessageRow.Type>,
) {
  if (rows.length === 0) return [] as ReadonlyArray<MessageView>
  const ids = rows.map((r) => r.id)
  const attRes = yield* attempt(() =>
    db
      .prepare(
        `SELECT id, message_id, file_unique_id, telegram_file_id, kind, mime_type, file_name,
                size_bytes, duration_sec, width, height, blob_sha256, mirror_status, mirror_error
         FROM attachments
         WHERE message_id IN (SELECT value FROM json_each(?1))
         ORDER BY created_at ASC`,
      )
      .bind(JSON.stringify(ids))
      .all(),
  )
  const attRows = yield* decodeAttachments(attRes.results)
  const byMessage = new Map<string, AttachmentView[]>()
  for (const att of attRows) {
    const list = byMessage.get(att.message_id) ?? []
    list.push(mapAttachment(att))
    byMessage.set(att.message_id, list)
  }
  return rows.map((row): MessageView => {
    const parsedMeta = Schema.decodeUnknownOption(MetaRecordJson)(row.meta_json)
    return {
      id: row.id,
      chatId: row.chat_id,
      telegramMessageId: row.telegram_message_id,
      threadId: row.thread_id,
      topicSlug: row.topic_slug,
      replyToMessageId: row.reply_to_message_id,
      senderUserId: row.sender_user_id,
      senderName: row.sender_name,
      direction: row.direction,
      kind: row.kind,
      text: row.text,
      caption: row.caption,
      meta: Option.isSome(parsedMeta) ? parsedMeta.value : {},
      status: row.status,
      statusNote: row.status_note,
      editedAt: row.edited_at,
      createdAt: row.created_at,
      attachments: byMessage.get(row.id) ?? [],
    }
  })
})

export const resolvePrimaryChatId = Effect.fn('grambox.store.primaryChatId')(function* (env: Env) {
  const configured = env.PRIMARY_CHAT_ID.trim()
  if (configured !== '') return configured
  const res = yield* attempt(() =>
    env.DB.prepare(
      'SELECT chat_id, title, is_forum, is_primary, allowed_user_ids_json FROM chats ORDER BY is_primary DESC, updated_at DESC LIMIT 1',
    ).all(),
  )
  const rows = yield* decodeChats(res.results)
  return rows[0]?.chat_id ?? ''
})

export const upsertChat = Effect.fn('grambox.store.upsertChat')(function* (
  db: D1Database,
  input: {
    readonly chatId: string
    readonly title: string
    readonly isForum: boolean
    readonly isPrimary: boolean
    readonly allowedUserIds?: ReadonlyArray<string>
  },
) {
  const nowIso = DateTime.formatIso(yield* DateTime.now)
  const usersJson = JSON.stringify(input.allowedUserIds ?? [])
  yield* attempt(() =>
    db
      .prepare(
        `INSERT INTO chats (chat_id, title, is_forum, is_primary, allowed_user_ids_json, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
         ON CONFLICT(chat_id) DO UPDATE SET
           title = CASE WHEN excluded.title != '' THEN excluded.title ELSE chats.title END,
           is_forum = excluded.is_forum,
           is_primary = MAX(chats.is_primary, excluded.is_primary),
           updated_at = excluded.updated_at`,
      )
      .bind(input.chatId, input.title, input.isForum ? 1 : 0, input.isPrimary ? 1 : 0, usersJson, nowIso)
      .run(),
  )
})

export const upsertTopic = Effect.fn('grambox.store.upsertTopic')(function* (
  db: D1Database,
  input: {
    readonly chatId: string
    readonly threadId: number
    readonly slug?: string
    readonly name: string
    readonly iconColor?: number | null
    readonly closed?: boolean
  },
) {
  const nowIso = DateTime.formatIso(yield* DateTime.now)
  const slug =
    input.slug !== undefined && input.slug.trim() !== '' ? slugifyTopic(input.slug) : slugifyTopic(input.name)
  yield* attempt(() =>
    db
      .prepare(
        `INSERT INTO topics (chat_id, thread_id, slug, name, icon_color, closed, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
         ON CONFLICT(chat_id, thread_id) DO UPDATE SET
           slug = CASE WHEN excluded.slug != '' THEN excluded.slug ELSE topics.slug END,
           name = CASE WHEN excluded.name != '' THEN excluded.name ELSE topics.name END,
           icon_color = COALESCE(excluded.icon_color, topics.icon_color),
           closed = excluded.closed,
           updated_at = excluded.updated_at`,
      )
      .bind(
        input.chatId,
        input.threadId,
        slug,
        input.name,
        input.iconColor ?? null,
        input.closed === true ? 1 : 0,
        nowIso,
      )
      .run(),
  )
  return slug
})

export const findTopicBySlug = Effect.fn('grambox.store.findTopicBySlug')(function* (
  db: D1Database,
  chatId: string,
  slug: string,
) {
  const res = yield* attempt(() =>
    db
      .prepare(
        'SELECT chat_id, thread_id, slug, name, icon_color, closed FROM topics WHERE chat_id = ?1 AND slug = ?2 LIMIT 1',
      )
      .bind(chatId, slug.trim().toLowerCase())
      .all(),
  )
  return (yield* decodeTopicsSimple(res.results))[0]
})

export const findTopicByThreadId = Effect.fn('grambox.store.findTopicByThreadId')(function* (
  db: D1Database,
  chatId: string,
  threadId: number,
) {
  const res = yield* attempt(() =>
    db
      .prepare(
        'SELECT chat_id, thread_id, slug, name, icon_color, closed FROM topics WHERE chat_id = ?1 AND thread_id = ?2 LIMIT 1',
      )
      .bind(chatId, threadId)
      .all(),
  )
  return (yield* decodeTopicsSimple(res.results))[0]
})

export const listTopics = Effect.fn('grambox.store.listTopics')(function* (
  env: Env,
  allowedTopics?: ReadonlyArray<string>,
) {
  const res = yield* attempt(() =>
    env.DB.prepare(
      `SELECT t.chat_id, t.thread_id, t.slug, t.name, t.icon_color, t.closed,
              COUNT(m.id) AS message_count,
              SUM(CASE WHEN m.status = 'open' AND m.direction = 'in' THEN 1 ELSE 0 END) AS open_count,
              MAX(m.created_at) AS last_message_at
       FROM topics t
       LEFT JOIN messages m ON m.chat_id = t.chat_id AND m.thread_id = t.thread_id
       GROUP BY t.chat_id, t.thread_id
       ORDER BY t.thread_id ASC`,
    ).all(),
  )
  const rows = yield* decodeTopicsAgg(res.results)
  return rows
    .filter((row) => isTopicAllowed(row.slug, allowedTopics))
    .map((row): TopicView => ({
      chatId: row.chat_id,
      threadId: row.thread_id,
      slug: row.slug,
      name: row.name,
      iconColor: row.icon_color,
      closed: row.closed === 1,
      messageCount: row.message_count,
      openCount: row.open_count,
      lastMessageAt: row.last_message_at,
    }))
})

export interface ListMessagesFilter {
  readonly topic?: string | undefined
  readonly status?: 'open' | 'addressed' | undefined
  readonly direction?: 'in' | 'out' | undefined
  readonly from?: string | undefined
  readonly since?: string | undefined
  readonly before?: string | undefined
  readonly hasMedia?: boolean | undefined
  readonly limit?: number | undefined
  readonly allowedTopics?: ReadonlyArray<string> | undefined
}

const MESSAGE_SELECT_COLS = `m.id, m.chat_id, m.telegram_message_id, m.thread_id, m.topic_slug,
  m.reply_to_message_id, m.sender_user_id, m.sender_name, m.direction,
  m.kind, m.text, m.caption, m.meta_json, m.status, m.status_note,
  m.edited_at, m.created_at`

const queryMessages = Effect.fn('grambox.store.queryMessages')(function* (
  db: D1Database,
  sql: string,
  params: ReadonlyArray<unknown>,
) {
  const res = yield* attempt(() =>
    db
      .prepare(sql)
      .bind(...params)
      .all(),
  )
  const rows = yield* decodeMessages(res.results)
  return yield* hydrateMessages(db, rows)
})

const buildScopeClause = (
  allowedTopics: ReadonlyArray<string> | undefined,
  clauses: string[],
  params: unknown[],
): void => {
  if (allowedTopics === undefined || allowedTopics.length === 0 || allowedTopics.includes('*')) return
  params.push(JSON.stringify(allowedTopics.map((t) => t.toLowerCase())))
  clauses.push(`m.topic_slug IN (SELECT value FROM json_each(?${params.length}))`)
}

export const listMessages = Effect.fn('grambox.store.listMessages')(function* (
  db: D1Database,
  filter: ListMessagesFilter,
) {
  const clauses: string[] = []
  const params: unknown[] = []
  buildScopeClause(filter.allowedTopics, clauses, params)
  if (filter.topic !== undefined && filter.topic !== '' && filter.topic !== 'all') {
    if (!isTopicAllowed(filter.topic, filter.allowedTopics)) return yield* refuse(403, 'topic_forbidden')
    params.push(filter.topic.toLowerCase())
    clauses.push(`m.topic_slug = ?${params.length}`)
  }
  if (filter.status !== undefined) {
    params.push(filter.status)
    clauses.push(`m.status = ?${params.length}`)
  }
  if (filter.direction !== undefined) {
    params.push(filter.direction)
    clauses.push(`m.direction = ?${params.length}`)
  }
  if (filter.from !== undefined && filter.from.trim() !== '') {
    params.push(`%${filter.from.trim().toLowerCase()}%`)
    clauses.push(`(LOWER(m.sender_name) LIKE ?${params.length} OR m.sender_user_id = ?${params.length + 1})`)
    params.push(filter.from.trim())
  }
  if (filter.since !== undefined && filter.since !== '') {
    params.push(filter.since)
    clauses.push(`m.created_at >= ?${params.length}`)
  }
  if (filter.before !== undefined && filter.before !== '') {
    params.push(filter.before)
    clauses.push(`m.created_at <= ?${params.length}`)
  }
  if (filter.hasMedia === true) {
    clauses.push('EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id)')
  }
  const limit = Math.max(1, Math.min(filter.limit ?? 50, 200))
  params.push(limit)
  const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`
  const sql = `SELECT ${MESSAGE_SELECT_COLS}
               FROM messages m
               ${where}
               ORDER BY m.created_at DESC, m.telegram_message_id DESC
               LIMIT ?${params.length}`
  return yield* queryMessages(db, sql, params)
})

export const searchMessages = Effect.fn('grambox.store.searchMessages')(function* (
  db: D1Database,
  rawQuery: string,
  options: { readonly limit?: number; readonly allowedTopics?: ReadonlyArray<string> } = {},
) {
  const parsed = parseSearchQuery(rawQuery)
  if (parsed.topic !== undefined && !isTopicAllowed(parsed.topic, options.allowedTopics)) {
    return yield* refuse(403, 'topic_forbidden')
  }
  if (parsed.ftsQuery === undefined) {
    return yield* listMessages(db, {
      topic: parsed.topic,
      from: parsed.from,
      status: parsed.status,
      hasMedia: parsed.hasMedia || undefined,
      since: parsed.after,
      before: parsed.before,
      limit: options.limit,
      allowedTopics: options.allowedTopics,
    })
  }
  const clauses: string[] = ['messages_fts MATCH ?1']
  const params: unknown[] = [parsed.ftsQuery]
  buildScopeClause(options.allowedTopics, clauses, params)
  if (parsed.topic !== undefined) {
    params.push(parsed.topic)
    clauses.push(`m.topic_slug = ?${params.length}`)
  }
  if (parsed.status !== undefined) {
    params.push(parsed.status)
    clauses.push(`m.status = ?${params.length}`)
  }
  if (parsed.from !== undefined) {
    params.push(`%${parsed.from}%`)
    clauses.push(`LOWER(m.sender_name) LIKE ?${params.length}`)
  }
  if (parsed.hasMedia) {
    clauses.push('EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id)')
  }
  if (parsed.after !== undefined) {
    params.push(parsed.after)
    clauses.push(`m.created_at >= ?${params.length}`)
  }
  if (parsed.before !== undefined) {
    params.push(parsed.before)
    clauses.push(`m.created_at <= ?${params.length}`)
  }
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200))
  params.push(limit)
  const sql = `SELECT ${MESSAGE_SELECT_COLS}
               FROM messages_fts
               JOIN messages m ON m.rowid = messages_fts.rowid
               WHERE ${clauses.join(' AND ')}
               ORDER BY bm25(messages_fts), m.created_at DESC
               LIMIT ?${params.length}`
  return yield* queryMessages(db, sql, params)
})

export const getAttachmentById = Effect.fn('grambox.store.getAttachment')(function* (
  db: D1Database,
  attachmentId: string,
  allowedTopics?: ReadonlyArray<string>,
) {
  const attRes = yield* attempt(() =>
    db
      .prepare(
        `SELECT a.id, a.message_id, a.file_unique_id, a.telegram_file_id, a.kind, a.mime_type, a.file_name,
                a.size_bytes, a.duration_sec, a.width, a.height, a.blob_sha256, a.mirror_status, a.mirror_error
         FROM attachments a
         WHERE a.id = ?1 LIMIT 1`,
      )
      .bind(attachmentId)
      .all(),
  )
  const att = (yield* decodeAttachments(attRes.results))[0]
  if (att === undefined) return undefined
  const msgRes = yield* attempt(() =>
    db.prepare('SELECT topic_slug FROM messages WHERE id = ?1 LIMIT 1').bind(att.message_id).all(),
  )
  const topicRow = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ topic_slug: Schema.String })))(
    msgRes.results,
  )
  const slug = Option.isSome(topicRow) ? topicRow.value[0]?.topic_slug : undefined
  if (slug !== undefined && !isTopicAllowed(slug, allowedTopics)) return yield* refuse(403, 'topic_forbidden')
  return mapAttachment(att)
})

export const updateMessageStatus = Effect.fn('grambox.store.updateStatus')(function* (
  db: D1Database,
  input: {
    readonly messageIds: ReadonlyArray<string>
    readonly status: 'open' | 'addressed'
    readonly note?: string
    readonly allowedTopics?: ReadonlyArray<string>
  },
) {
  if (input.messageIds.length === 0) return { updated: 0 }
  const res = yield* attempt(() =>
    db
      .prepare('SELECT id, topic_slug FROM messages WHERE id IN (SELECT value FROM json_each(?1))')
      .bind(JSON.stringify(input.messageIds))
      .all(),
  )
  const found = yield* mustDecode(
    Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ id: Schema.String, topic_slug: Schema.String }))),
    'message scope check',
  )(res.results)
  for (const row of found) {
    if (!isTopicAllowed(row.topic_slug, input.allowedTopics)) return yield* refuse(403, 'topic_forbidden')
  }
  const note = (input.note ?? '').trim().slice(0, 500)
  const stmts = found.map((row) =>
    db.prepare('UPDATE messages SET status = ?2, status_note = ?3 WHERE id = ?1').bind(row.id, input.status, note),
  )
  if (stmts.length > 0) yield* attempt(() => db.batch(stmts))
  return { updated: stmts.length }
})
