/**
 * Idempotently backfills a local JSONL Telegram archive (plus optional media directory) into Grambox D1 + R2.
 *
 *   bun run tg:backfill ~/.local/share/my-tg/history.jsonl
 */
import { Option, Schema } from 'effect'
import { existsSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { grambox } from '../grambox.config.ts'
import { sha256Hex } from '../src/Crypto.ts'
import { accountPair, cfD1Query, findD1Uuid } from './cloud.ts'

const BackfillAttachmentSchema = Schema.Struct({
  kind: Schema.optionalKey(Schema.String),
  fileId: Schema.optionalKey(Schema.String),
  fileUniqueId: Schema.optionalKey(Schema.String),
  mimeType: Schema.optionalKey(Schema.String),
  fileName: Schema.optionalKey(Schema.String),
  durationSec: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  localPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const HistoryLineSchema = Schema.Struct({
  chatId: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  messageId: Schema.Number,
  threadId: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  topic: Schema.optionalKey(Schema.NullOr(Schema.String)),
  date: Schema.optionalKey(Schema.String),
  dateIso: Schema.optionalKey(Schema.String),
  from: Schema.optionalKey(Schema.String),
  fromName: Schema.optionalKey(Schema.String),
  fromId: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  replyToMessageId: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  direction: Schema.optionalKey(Schema.Literals(['in', 'out'])),
  kind: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  caption: Schema.optionalKey(Schema.String),
  mediaPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  mediaKind: Schema.optionalKey(Schema.NullOr(Schema.String)),
  mimeType: Schema.optionalKey(Schema.NullOr(Schema.String)),
  fileUniqueId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  fileId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  attachments: Schema.optionalKey(Schema.Array(BackfillAttachmentSchema)),
})

const cfR2Put = async (
  accountId: string,
  cfToken: string,
  bucket: string,
  key: string,
  bytes: Uint8Array,
  mimeType: string,
): Promise<void> => {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${bucket}/objects/${encodeURIComponent(key)}`,
    {
      method: 'PUT',
      headers: { authorization: `Bearer ${cfToken}`, 'content-type': mimeType },
      body: copy,
    },
  )
  if (!res.ok) throw new Error(`R2 put failed (${res.status}): ${await res.text()}`)
}

const inferMime = (path: string, fallback: string): string => {
  const lower = path.toLowerCase()
  if (lower.endsWith('.ogg') || lower.endsWith('.oga')) return 'audio/ogg'
  if (lower.endsWith('.mp3')) return 'audio/mpeg'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.mp4')) return 'video/mp4'
  return fallback
}

const KNOWN_MEDIA_KINDS = new Set(['voice', 'audio', 'photo', 'video', 'document'])

const resolveMediaKind = (raw: string | null | undefined, mime: string): string => {
  if (raw !== undefined && raw !== null && KNOWN_MEDIA_KINDS.has(raw)) return raw
  if (mime.startsWith('audio/')) return 'voice'
  if (mime.startsWith('image/')) return 'photo'
  if (mime.startsWith('video/')) return 'video'
  return 'document'
}

const optStr = (val: string | null | undefined): string | undefined =>
  val === undefined || val === null ? undefined : val

const collectMediaEntries = (
  row: typeof HistoryLineSchema.Type,
): ReadonlyArray<typeof BackfillAttachmentSchema.Type> => {
  if (row.attachments !== undefined && row.attachments.length > 0) return row.attachments
  const mediaPath = optStr(row.mediaPath)
  if (mediaPath === undefined) return []
  const kind = optStr(row.mediaKind)
  const fileId = optStr(row.fileId)
  const fileUniqueId = optStr(row.fileUniqueId)
  const mimeType = optStr(row.mimeType)
  return [
    {
      ...(kind === undefined ? {} : { kind }),
      ...(fileId === undefined ? {} : { fileId }),
      ...(fileUniqueId === undefined ? {} : { fileUniqueId }),
      ...(mimeType === undefined ? {} : { mimeType }),
      localPath: mediaPath,
    },
  ]
}

const mirrorLocalMedia = async (params: {
  readonly accountId: string
  readonly cfToken: string
  readonly dbId: string
  readonly bucket: string
  readonly msgId: string
  readonly row: typeof HistoryLineSchema.Type
  readonly createdAt: string
}): Promise<number> => {
  let count = 0
  for (const att of collectMediaEntries(params.row)) {
    const mediaPath = att.localPath ?? null
    if (mediaPath === null || !existsSync(mediaPath)) continue
    const bytes = new Uint8Array(readFileSync(mediaPath))
    const sha = await sha256Hex(bytes)
    const mime = inferMime(mediaPath, att.mimeType ?? 'application/octet-stream')
    await cfR2Put(params.accountId, params.cfToken, params.bucket, `blobs/${sha}`, bytes, mime)
    const kind = resolveMediaKind(att.kind, mime)
    const uniqueId = att.fileUniqueId ?? `backfill_${sha.slice(0, 24)}`
    await cfD1Query(
      params.accountId,
      params.cfToken,
      params.dbId,
      `INSERT INTO attachments (
         id, message_id, file_unique_id, telegram_file_id, kind, mime_type, file_name,
         size_bytes, duration_sec, width, height, blob_sha256, mirror_status, mirror_error, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, NULL, ?10, 'ready', '', ?11, ?11)
       ON CONFLICT(id) DO NOTHING`,
      [
        `att_bf_${params.row.messageId}_${sha.slice(0, 8)}`,
        params.msgId,
        uniqueId,
        att.fileId ?? '',
        kind,
        mime,
        att.fileName ?? basename(mediaPath),
        bytes.byteLength,
        att.durationSec ?? null,
        sha,
        params.createdAt,
      ],
    )
    count += 1
  }
  return count
}

const importHistoryRow = async (params: {
  readonly accountId: string
  readonly cfToken: string
  readonly dbId: string
  readonly bucket: string
  readonly row: typeof HistoryLineSchema.Type
}): Promise<{ readonly imported: number; readonly mirrored: number }> => {
  const { row } = params
  const chatId = String(row.chatId ?? grambox.chatId ?? '')
  if (chatId === '') return { imported: 0, mirrored: 0 }
  const msgId = `${chatId}:${row.messageId}`
  const createdAt = row.dateIso ?? row.date ?? new Date().toISOString()
  const direction = row.direction ?? 'in'
  const firstAttKind = row.attachments?.[0]?.kind
  await cfD1Query(
    params.accountId,
    params.cfToken,
    params.dbId,
    `INSERT INTO messages (
       id, chat_id, telegram_message_id, thread_id, topic_slug, reply_to_message_id,
       sender_user_id, sender_name, direction, kind, text, caption, entities_json,
       meta_json, status, status_note, edited_at, created_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, '[]', '{}', ?13, '', NULL, ?14)
     ON CONFLICT(chat_id, telegram_message_id) DO NOTHING`,
    [
      msgId,
      chatId,
      row.messageId,
      row.threadId ?? 0,
      (row.topic ?? 'general').toLowerCase(),
      row.replyToMessageId ?? null,
      String(row.fromId ?? ''),
      row.fromName ?? row.from ?? 'Unknown',
      direction,
      row.kind ?? firstAttKind ?? 'text',
      row.text ?? '',
      row.caption ?? '',
      direction === 'out' ? 'addressed' : 'open',
      createdAt,
    ],
  )
  const mirrored = await mirrorLocalMedia({ ...params, msgId, createdAt })
  return { imported: 1, mirrored }
}

const main = async () => {
  const filePath = process.argv[2]
  if (filePath === undefined || !existsSync(filePath)) {
    throw new Error('Usage: bun run tg:backfill <path/to/history.jsonl>')
  }
  const { CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: cfToken } = accountPair()
  const dbId = await findD1Uuid(accountId, cfToken, `${grambox.name}-db`)
  const bucket = `${grambox.name}-blobs`
  const lines = readFileSync(filePath, 'utf8')
    .split(/\r?\n/u)
    .filter((l) => l.trim() !== '')
  let imported = 0
  let mirrored = 0
  for (const rawLine of lines) {
    const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(HistoryLineSchema))(rawLine)
    if (Option.isNone(parsed)) continue
    const counts = await importHistoryRow({ accountId, cfToken, dbId, bucket, row: parsed.value })
    imported += counts.imported
    mirrored += counts.mirrored
  }
  console.log(`Backfill complete: ${imported} messages imported, ${mirrored} media files mirrored to R2 (${bucket}).`)
}

await main()
