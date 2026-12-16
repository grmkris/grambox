/**
 * Scoped MCP tools for Grambox (`/mcp`) with closed JSON Schemas (`mysi` Code Mode portable)
 * and native multimodal `image` / `audio` content blocks for mirrored Telegram attachments.
 */
import { Effect, Option, Schema } from 'effect'
import { readBlobBytes } from './Blobs.ts'
import { slugifyTopic } from './Config.ts'
import { decodeBase64Bytes, toBase64 } from './Crypto.ts'
import type { Env } from './Env.ts'
import { refuse } from './Http.ts'
import { type McpScope, type Refused, sendPayloadFields, type Unavailable } from './Model.ts'
import type { VerifiedMcpPrincipal } from './OAuth.ts'
import { sendToTopic } from './Send.ts'
import {
  findTopicBySlug,
  getAttachmentById,
  listMessages,
  listTopics,
  resolvePrimaryChatId,
  searchMessages,
  updateMessageStatus,
  upsertTopic,
} from './Store.ts'
import { type TelegramTransport, tgCloseForumTopic, tgCreateForumTopic, tgEditForumTopic } from './Telegram.ts'

type McpContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string }
  | { readonly type: 'audio'; readonly data: string; readonly mimeType: string }

export interface McpToolDef {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
  readonly annotations: {
    readonly readOnlyHint?: boolean
    readonly destructiveHint?: boolean
    readonly idempotentHint?: boolean
    readonly openWorldHint?: boolean
  }
  readonly run: (
    env: Env,
    principal: VerifiedMcpPrincipal,
    args: unknown,
    origin: string,
    transport?: TelegramTransport,
  ) => Effect.Effect<ReadonlyArray<McpContentBlock>, Refused | Unavailable>
}

const requireScope = (principal: VerifiedMcpPrincipal, scope: McpScope): Effect.Effect<void, Refused> =>
  principal.scopes.has(scope) ? Effect.void : refuse(403, 'insufficient_scope', `Requires ${scope}`)

const decodeArgs = <A>(decode: (input: unknown) => Option.Option<A>, raw: unknown): Effect.Effect<A, Refused> => {
  const decoded = decode(raw)
  return Option.isSome(decoded) ? Effect.succeed(decoded.value) : refuse(400, 'invalid_arguments')
}

const jsonText = (value: unknown): ReadonlyArray<McpContentBlock> => [
  { type: 'text', text: JSON.stringify(value, null, 2) },
]

const ListTopicsArgs = Schema.Struct({})

const ReadMessagesArgs = Schema.Struct({
  topic: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Literals(['open', 'addressed'])),
  direction: Schema.optionalKey(Schema.Literals(['in', 'out'])),
  from: Schema.optionalKey(Schema.String),
  since: Schema.optionalKey(Schema.String),
  before: Schema.optionalKey(Schema.String),
  hasMedia: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(Schema.Int),
})

const SearchArgs = Schema.Struct({
  query: Schema.String,
  limit: Schema.optionalKey(Schema.Int),
})

const GetAttachmentArgs = Schema.Struct({
  attachmentId: Schema.String,
  includeInlineBytes: Schema.optionalKey(Schema.Boolean),
})

const PostMessageArgs = Schema.Struct({
  operationId: Schema.String,
  ...sendPayloadFields,
})

const MarkStatusArgs = Schema.Struct({
  messageIds: Schema.NonEmptyArray(Schema.String),
  status: Schema.Literals(['open', 'addressed']),
  note: Schema.optionalKey(Schema.String),
})

const SetupTopicArgs = Schema.Struct({
  action: Schema.Literals(['create', 'rename', 'close', 'reopen']),
  slug: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  iconColor: Schema.optionalKey(Schema.Int),
})

const MAX_INLINE_MCP_BYTES = 4_194_304

const runGetAttachment = Effect.fn('grambox.mcp.getAttachment')(function* (
  env: Env,
  principal: VerifiedMcpPrincipal,
  args: unknown,
  origin: string,
) {
  yield* requireScope(principal, 'tg:read')
  const input = yield* decodeArgs(Schema.decodeUnknownOption(GetAttachmentArgs), args)
  const att = yield* getAttachmentById(env.DB, input.attachmentId, principal.allowedTopics)
  if (att === undefined) return yield* refuse(404, 'attachment_not_found')
  const summary = {
    ...att,
    absoluteUrl: att.url === null ? null : `${origin}${att.url}`,
  }
  const wantInline = input.includeInlineBytes ?? true
  if (!wantInline || att.mirrorStatus !== 'ready' || att.blobSha256 === null) {
    return jsonText(summary)
  }
  const bytes = yield* readBlobBytes(env, att.blobSha256)
  if (bytes === undefined) return jsonText(summary)
  if (bytes.byteLength > MAX_INLINE_MCP_BYTES) {
    return jsonText({ ...summary, inlineOmittedReason: 'exceeds_4mb_inline_limit' })
  }
  const b64 = toBase64(bytes)
  if (att.mimeType.startsWith('image/')) {
    const blocks: ReadonlyArray<McpContentBlock> = [
      { type: 'text', text: JSON.stringify(summary, null, 2) },
      { type: 'image', data: b64, mimeType: att.mimeType },
    ]
    return blocks
  }
  if (att.mimeType.startsWith('audio/')) {
    const blocks: ReadonlyArray<McpContentBlock> = [
      { type: 'text', text: JSON.stringify(summary, null, 2) },
      { type: 'audio', data: b64, mimeType: att.mimeType },
    ]
    return blocks
  }
  return jsonText({ ...summary, base64: b64 })
})

const decodeOutboundMedia = (
  input: (typeof PostMessageArgs.Type)['media'],
): Effect.Effect<
  | {
      readonly kind: 'photo' | 'video' | 'audio' | 'document'
      readonly bytes: Uint8Array
      readonly fileName: string
      readonly mimeType: string
    }
  | undefined,
  Refused
> => {
  if (input === undefined) return Effect.succeed(undefined)
  const decoded = decodeBase64Bytes(input.base64)
  if (decoded === undefined || decoded.byteLength === 0) return refuse(400, 'invalid_media_base64')
  return Effect.succeed({ kind: input.kind, bytes: decoded, fileName: input.fileName, mimeType: input.mimeType })
}

const runPostMessage = Effect.fn('grambox.mcp.postMessage')(function* (
  env: Env,
  principal: VerifiedMcpPrincipal,
  args: unknown,
  transport?: TelegramTransport,
) {
  yield* requireScope(principal, 'tg:post')
  const input = yield* decodeArgs(Schema.decodeUnknownOption(PostMessageArgs), args)
  const media = yield* decodeOutboundMedia(input.media)
  const res = yield* sendToTopic(
    env,
    {
      operationId: input.operationId,
      source: 'mcp',
      senderName: `MCP (${principal.email})`,
      topic: input.topic,
      text: input.text ?? '',
      ...(input.parseMode === undefined ? {} : { parseMode: input.parseMode }),
      ...(input.replyToMessageId === undefined ? {} : { replyToMessageId: input.replyToMessageId }),
      ...(input.disableNotification === undefined ? {} : { disableNotification: input.disableNotification }),
      ...(input.disableWebPagePreview === undefined ? {} : { disableWebPagePreview: input.disableWebPagePreview }),
      ...(input.meta === undefined ? {} : { meta: input.meta }),
      ...(media === undefined ? {} : { media }),
      ...(principal.allowedTopics === undefined ? {} : { allowedTopics: principal.allowedTopics }),
    },
    transport,
  )
  return jsonText(res)
})

const runSetupTopic = Effect.fn('grambox.mcp.setupTopic')(function* (
  env: Env,
  principal: VerifiedMcpPrincipal,
  args: unknown,
  transport?: TelegramTransport,
) {
  yield* requireScope(principal, 'tg:admin')
  const input = yield* decodeArgs(Schema.decodeUnknownOption(SetupTopicArgs), args)
  const chatId = yield* resolvePrimaryChatId(env)
  if (chatId === '') return yield* refuse(400, 'chat_not_configured')

  if (input.action === 'create') {
    const name = (input.name ?? '').trim()
    if (name === '') return yield* refuse(400, 'missing_name')
    const slug = slugifyTopic(input.slug ?? name)
    const existing = yield* findTopicBySlug(env.DB, chatId, slug)
    if (existing !== undefined) return jsonText({ created: false, topic: existing })
    const created = yield* tgCreateForumTopic(
      env.TELEGRAM_BOT_TOKEN,
      { chatId, name, ...(input.iconColor === undefined ? {} : { iconColor: input.iconColor }) },
      transport,
    )
    yield* upsertTopic(env.DB, {
      chatId,
      threadId: created.message_thread_id,
      slug,
      name: created.name,
      iconColor: created.icon_color ?? null,
    })
    return jsonText({ created: true, slug, threadId: created.message_thread_id, name: created.name })
  }

  const slug = slugifyTopic(input.slug ?? '')
  const target = yield* findTopicBySlug(env.DB, chatId, slug)
  if (target === undefined) return yield* refuse(404, 'topic_not_found')

  if (input.action === 'rename') {
    const name = (input.name ?? '').trim()
    if (name === '') return yield* refuse(400, 'missing_name')
    yield* tgEditForumTopic(env.TELEGRAM_BOT_TOKEN, { chatId, threadId: target.thread_id, name }, transport)
    yield* upsertTopic(env.DB, {
      chatId,
      threadId: target.thread_id,
      slug: target.slug,
      name,
      closed: target.closed === 1,
    })
    return jsonText({ ok: true, slug: target.slug, name })
  }

  const reopen = input.action === 'reopen'
  yield* tgCloseForumTopic(env.TELEGRAM_BOT_TOKEN, { chatId, threadId: target.thread_id, reopen }, transport)
  yield* upsertTopic(env.DB, {
    chatId,
    threadId: target.thread_id,
    slug: target.slug,
    name: target.name,
    closed: !reopen,
  })
  return jsonText({ ok: true, slug: target.slug, closed: !reopen })
})

export const mcpTools: ReadonlyArray<McpToolDef> = [
  {
    name: 'tg_list_topics',
    title: 'List Telegram topics',
    description:
      'List allowed Telegram forum topics with total message counts, open/unaddressed counts, and latest activity.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, idempotentHint: true },
    run: (env, principal, args) =>
      Effect.gen(function* () {
        yield* requireScope(principal, 'tg:read')
        yield* decodeArgs(Schema.decodeUnknownOption(ListTopicsArgs), args)
        return jsonText(yield* listTopics(env, principal.allowedTopics))
      }),
  },
  {
    name: 'tg_read_messages',
    title: 'Read Telegram messages',
    description:
      'Read archived messages from one topic or across allowed topics, including reply links, attachment descriptors, and cross-app meta bookmarks.',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'Topic slug (e.g. "media", "brainstorm") or "all".' },
        status: { type: 'string', enum: ['open', 'addressed'] },
        direction: { type: 'string', enum: ['in', 'out'] },
        from: { type: 'string', description: 'Sender name substring or Telegram user ID.' },
        since: { type: 'string', description: 'ISO-8601 lower bound on createdAt.' },
        before: { type: 'string', description: 'ISO-8601 upper bound on createdAt.' },
        hasMedia: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
    run: (env, principal, args) =>
      Effect.gen(function* () {
        yield* requireScope(principal, 'tg:read')
        const input = yield* decodeArgs(Schema.decodeUnknownOption(ReadMessagesArgs), args)
        return jsonText(
          yield* listMessages(env.DB, {
            ...input,
            allowedTopics: principal.allowedTopics,
          }),
        )
      }),
  },
  {
    name: 'tg_search',
    title: 'Search Telegram archive',
    description:
      'Run diacritic-insensitive FTS5 full-text search with optional operators: topic:, from:, status:, has:media, before:, after:.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (e.g. "topic:media has:media voice" or "UPN").' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
    run: (env, principal, args) =>
      Effect.gen(function* () {
        yield* requireScope(principal, 'tg:read')
        const input = yield* decodeArgs(Schema.decodeUnknownOption(SearchArgs), args)
        return jsonText(
          yield* searchMessages(env.DB, input.query, {
            ...(input.limit === undefined ? {} : { limit: input.limit }),
            ...(principal.allowedTopics === undefined ? {} : { allowedTopics: principal.allowedTopics }),
          }),
        )
      }),
  },
  {
    name: 'tg_get_attachment',
    title: 'Fetch Telegram attachment',
    description:
      'Retrieve a mirrored photo, voice note (.ogg), audio, video, or document from R2. Returns native image/audio MCP blocks for direct multimodal inspection.',
    inputSchema: {
      type: 'object',
      properties: {
        attachmentId: { type: 'string' },
        includeInlineBytes: {
          type: 'boolean',
          description: 'Default true; returns image/audio content block up to 4 MB.',
        },
      },
      required: ['attachmentId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
    run: (env, principal, args, origin) => runGetAttachment(env, principal, args, origin),
  },
  {
    name: 'tg_post_message',
    title: 'Post message to Telegram topic',
    description:
      'Send a text or media message into an allowed Telegram forum topic with idempotent operationId protection and optional cross-app meta bookmark.',
    inputSchema: {
      type: 'object',
      properties: {
        operationId: { type: 'string', description: 'Unique idempotency key to prevent duplicate sends.' },
        topic: { type: 'string', description: 'Target topic slug (e.g. "media", "features", "general").' },
        text: { type: 'string', description: 'Message text or media caption.' },
        parseMode: { type: 'string', enum: ['HTML', 'MarkdownV2'] },
        replyToMessageId: { type: 'integer' },
        disableNotification: { type: 'boolean' },
        disableWebPagePreview: { type: 'boolean' },
        meta: {
          type: 'object',
          additionalProperties: true,
          description: 'Invisible structured cross-app metadata saved in archive.',
        },
        media: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['photo', 'video', 'audio', 'document'] },
            base64: { type: 'string' },
            fileName: { type: 'string' },
            mimeType: { type: 'string' },
          },
          required: ['kind', 'base64', 'fileName', 'mimeType'],
          additionalProperties: false,
        },
      },
      required: ['operationId', 'topic'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    run: (env, principal, args, _origin, transport) => runPostMessage(env, principal, args, transport),
  },
  {
    name: 'tg_mark_status',
    title: 'Mark Telegram messages open or addressed',
    description:
      'Update local archive triage status (`open` or `addressed`) and optional note for one or more message IDs without posting to Telegram.',
    inputSchema: {
      type: 'object',
      properties: {
        messageIds: { type: 'array', items: { type: 'string' }, minItems: 1 },
        status: { type: 'string', enum: ['open', 'addressed'] },
        note: { type: 'string' },
      },
      required: ['messageIds', 'status'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, idempotentHint: true },
    run: (env, principal, args) =>
      Effect.gen(function* () {
        yield* requireScope(principal, 'tg:post')
        const input = yield* decodeArgs(Schema.decodeUnknownOption(MarkStatusArgs), args)
        return jsonText(
          yield* updateMessageStatus(env.DB, {
            messageIds: input.messageIds,
            status: input.status,
            ...(input.note === undefined ? {} : { note: input.note }),
            ...(principal.allowedTopics === undefined ? {} : { allowedTopics: principal.allowedTopics }),
          }),
        )
      }),
  },
  {
    name: 'tg_setup_topic',
    title: 'Manage Telegram forum topics',
    description: 'Create, rename, close, or reopen a Telegram forum topic and sync it into Grambox D1.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'rename', 'close', 'reopen'] },
        slug: { type: 'string' },
        name: { type: 'string' },
        iconColor: { type: 'integer' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
    run: (env, principal, args, _origin, transport) => runSetupTopic(env, principal, args, transport),
  },
]
