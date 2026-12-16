/** Shared domain schemas, typed errors, and browser-safe view models for Grambox. */
import { Data, Schema } from 'effect'

export class Refused extends Data.TaggedError('Refused')<{
  readonly status: number
  readonly error: string
  readonly detail?: string
}> {}

export class Unavailable extends Data.TaggedError('Unavailable')<{
  readonly cause: unknown
}> {}

export const McpScopeSchema = Schema.Literals(['tg:read', 'tg:post', 'tg:admin'])
export type McpScope = typeof McpScopeSchema.Type

export const MessageDirectionSchema = Schema.Literals(['in', 'out'])

export const MessageStatusSchema = Schema.Literals(['open', 'addressed'])

export const AttachmentKindSchema = Schema.Literals([
  'voice',
  'audio',
  'photo',
  'video',
  'video_note',
  'document',
  'sticker',
])
export type AttachmentKind = typeof AttachmentKindSchema.Type

export const MirrorStatusSchema = Schema.Literals(['pending', 'ready', 'too_large', 'failed'])

export const TopicViewSchema = Schema.Struct({
  chatId: Schema.String,
  threadId: Schema.Int,
  slug: Schema.String,
  name: Schema.String,
  iconColor: Schema.NullOr(Schema.Int),
  closed: Schema.Boolean,
  messageCount: Schema.Int,
  openCount: Schema.Int,
  lastMessageAt: Schema.NullOr(Schema.String),
})
export type TopicView = typeof TopicViewSchema.Type

const AttachmentViewSchema = Schema.Struct({
  id: Schema.String,
  messageId: Schema.String,
  fileUniqueId: Schema.String,
  telegramFileId: Schema.String,
  kind: AttachmentKindSchema,
  mimeType: Schema.String,
  fileName: Schema.String,
  sizeBytes: Schema.Int,
  durationSec: Schema.NullOr(Schema.Int),
  width: Schema.NullOr(Schema.Int),
  height: Schema.NullOr(Schema.Int),
  blobSha256: Schema.NullOr(Schema.String),
  mirrorStatus: MirrorStatusSchema,
  mirrorError: Schema.String,
  url: Schema.NullOr(Schema.String),
})
export type AttachmentView = typeof AttachmentViewSchema.Type

export const MessageViewSchema = Schema.Struct({
  id: Schema.String,
  chatId: Schema.String,
  telegramMessageId: Schema.Int,
  threadId: Schema.Int,
  topicSlug: Schema.String,
  replyToMessageId: Schema.NullOr(Schema.Int),
  senderUserId: Schema.String,
  senderName: Schema.String,
  direction: MessageDirectionSchema,
  kind: Schema.String,
  text: Schema.String,
  caption: Schema.String,
  meta: Schema.Record(Schema.String, Schema.Unknown),
  status: MessageStatusSchema,
  statusNote: Schema.String,
  editedAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  attachments: Schema.Array(AttachmentViewSchema),
})
export type MessageView = typeof MessageViewSchema.Type

export const NotifyTokenViewSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  tokenPrefix: Schema.String,
  allowedTopics: Schema.Array(Schema.String),
  createdBy: Schema.String,
  lastUsedAt: Schema.NullOr(Schema.String),
  revokedAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
})
export type NotifyTokenView = typeof NotifyTokenViewSchema.Type

export const OAuthGrantViewSchema = Schema.Struct({
  grantId: Schema.String,
  clientId: Schema.String,
  clientName: Schema.String,
  subjectEmail: Schema.String,
  status: Schema.String,
  scopes: Schema.Array(Schema.String),
  allowedTopics: Schema.Array(Schema.String),
  expiresAt: Schema.String,
  createdAt: Schema.String,
})
export type OAuthGrantView = typeof OAuthGrantViewSchema.Type

export const PasskeyViewSchema = Schema.Struct({
  credentialId: Schema.String,
  name: Schema.String,
  createdAt: Schema.String,
  lastUsedAt: Schema.NullOr(Schema.String),
})
export type PasskeyView = typeof PasskeyViewSchema.Type

const OutboundMediaPayloadSchema = Schema.Struct({
  kind: Schema.Literals(['photo', 'video', 'audio', 'document']),
  base64: Schema.String,
  fileName: Schema.String,
  mimeType: Schema.String,
})

export const sendPayloadFields = {
  topic: Schema.String,
  text: Schema.optionalKey(Schema.String),
  parseMode: Schema.optionalKey(Schema.Literals(['HTML', 'MarkdownV2'])),
  replyToMessageId: Schema.optionalKey(Schema.Int),
  disableNotification: Schema.optionalKey(Schema.Boolean),
  disableWebPagePreview: Schema.optionalKey(Schema.Boolean),
  meta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  media: Schema.optionalKey(OutboundMediaPayloadSchema),
} as const

export const WebhookStatusViewSchema = Schema.Struct({
  botUsername: Schema.NullOr(Schema.String),
  botId: Schema.NullOr(Schema.Number),
  chatId: Schema.String,
  webhookUrl: Schema.String,
  pendingUpdateCount: Schema.Int,
  lastErrorDate: Schema.NullOr(Schema.Number),
  lastErrorMessage: Schema.NullOr(Schema.String),
  ok: Schema.Boolean,
})
export type WebhookStatusView = typeof WebhookStatusViewSchema.Type
