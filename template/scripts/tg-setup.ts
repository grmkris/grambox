/**
 * Provisions Telegram forum topics, seeds D1 `chats` & `topics`, and registers the Telegram webhook.
 *
 *   bun run tg:setup
 *   bun run tg:setup --webhook-url https://tg.example.com/webhook/telegram
 *   bun run tg:setup --topics-json '{"payments":3,"stats":4}'
 */
import { Option, Schema } from 'effect'
import { grambox } from '../grambox.config.ts'
import { slugifyTopic } from '../src/Config.ts'
import { accountPair, cfD1Query, findD1Uuid } from './cloud.ts'
import { readSecrets } from './secrets.ts'

const TgEnvelopeSchema = Schema.Struct({
  ok: Schema.Boolean,
  result: Schema.optionalKey(Schema.Unknown),
  description: Schema.optionalKey(Schema.String),
})
const TgMeSchema = Schema.Struct({ id: Schema.Number, username: Schema.optionalKey(Schema.String) })
const TgCreatedTopicSchema = Schema.Struct({ message_thread_id: Schema.Number, name: Schema.String })
const TgUpdatesSchema = Schema.Array(
  Schema.Struct({
    message: Schema.optionalKey(
      Schema.Struct({
        chat: Schema.Struct({
          id: Schema.Number,
          type: Schema.optionalKey(Schema.String),
          title: Schema.optionalKey(Schema.String),
        }),
      }),
    ),
  }),
)
const ExistingTopicsSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number))

const discoverSupergroupChatId = async (botToken: string): Promise<string | undefined> => {
  const updates = await tgCall(botToken, 'getUpdates', { limit: 50 }, Schema.decodeUnknownSync(TgUpdatesSchema))
  for (let i = updates.length - 1; i >= 0; i -= 1) {
    const chat = updates[i]?.message?.chat
    if (chat !== undefined && (chat.type === 'supergroup' || chat.type === 'group')) {
      console.log(`Discovered group chat via getUpdates: ${chat.title ?? '(untitled)'} (${chat.id})`)
      return String(chat.id)
    }
  }
  return undefined
}

const argValue = (flag: string): string | undefined => {
  const idx = process.argv.indexOf(flag)
  return idx === -1 ? undefined : process.argv[idx + 1]
}

const tgCall = async <A>(
  token: string,
  method: string,
  payload: Record<string, unknown>,
  decode: (input: unknown) => A,
): Promise<A> => {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const env = Schema.decodeUnknownSync(TgEnvelopeSchema)(await res.json())
  if (!env.ok) throw new Error(`Telegram ${method} failed: ${env.description ?? res.statusText}`)
  return decode(env.result)
}

const syncTopics = async (params: {
  readonly botToken: string
  readonly chatId: string
  readonly accountId: string
  readonly cfToken: string
  readonly dbId: string
  readonly existingMap: Readonly<Record<string, number>>
  readonly nowIso: string
}): Promise<Record<string, number>> => {
  const resolvedTopics: Record<string, number> = {}
  for (const seed of grambox.topics) {
    const slug = slugifyTopic(seed.slug)
    const knownId = params.existingMap[slug]
    let threadId: number
    if (knownId !== undefined && Number.isInteger(knownId) && knownId > 0) {
      threadId = knownId
      console.log(`  topic #${slug} -> existing thread ${threadId}`)
    } else {
      const created = await tgCall(
        params.botToken,
        'createForumTopic',
        {
          chat_id: params.chatId,
          name: seed.name,
          ...(seed.iconColor === undefined ? {} : { icon_color: seed.iconColor }),
        },
        Schema.decodeUnknownSync(TgCreatedTopicSchema),
      )
      threadId = created.message_thread_id
      console.log(`  topic #${slug} -> created thread ${threadId}`)
    }
    resolvedTopics[slug] = threadId
    await cfD1Query(
      params.accountId,
      params.cfToken,
      params.dbId,
      `INSERT INTO topics (chat_id, thread_id, slug, name, icon_color, closed, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?6)
       ON CONFLICT(chat_id, thread_id) DO UPDATE SET slug = excluded.slug, name = excluded.name, updated_at = excluded.updated_at`,
      [params.chatId, threadId, slug, seed.name, seed.iconColor ?? null, params.nowIso],
    )
  }
  return resolvedTopics
}

const main = async () => {
  const secrets = readSecrets(grambox.gramboxEnv)
  const botToken = secrets.get('TELEGRAM_BOT_TOKEN') ?? ''
  const webhookSecret = secrets.get('TELEGRAM_WEBHOOK_SECRET') ?? ''
  if (botToken === '' || webhookSecret === '') {
    throw new Error(`Set TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET in ${grambox.gramboxEnv}`)
  }
  const webhookUrl =
    argValue('--webhook-url') ??
    (grambox.host === undefined ? undefined : `https://${grambox.host.host}/webhook/telegram`)
  if (webhookUrl === undefined) {
    throw new Error('No host in grambox.config.ts — pass --webhook-url https://<worker>/webhook/telegram')
  }
  const me = await tgCall(botToken, 'getMe', {}, Schema.decodeUnknownSync(TgMeSchema))
  console.log(`Bot verified: @${me.username ?? me.id} (${me.id})`)
  const chatId =
    argValue('--chat-id') ??
    secrets.get('TELEGRAM_CHAT_ID') ??
    grambox.chatId ??
    (await discoverSupergroupChatId(botToken)) ??
    ''
  if (chatId === '') {
    throw new Error(
      `Could not determine TELEGRAM_CHAT_ID. Add @${me.username ?? 'your_bot'} to your supergroup, send one message there, and re-run \`bun run tg:setup\` (or pass --chat-id -100...).`,
    )
  }
  const existingRaw = argValue('--topics-json') ?? secrets.get('TELEGRAM_TOPICS') ?? '{}'
  const existingMap: Readonly<Record<string, number>> = Option.getOrElse(
    Schema.decodeUnknownOption(ExistingTopicsSchema)(existingRaw),
    (): Readonly<Record<string, number>> => ({}),
  )
  const { CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: cfToken } = accountPair()
  const dbId = await findD1Uuid(accountId, cfToken, `${grambox.name}-db`)
  const nowIso = new Date().toISOString()

  await cfD1Query(
    accountId,
    cfToken,
    dbId,
    `INSERT INTO chats (chat_id, title, is_forum, is_primary, allowed_user_ids_json, created_at, updated_at)
     VALUES (?1, ?2, 1, 1, ?3, ?4, ?4)
     ON CONFLICT(chat_id) DO UPDATE SET title = excluded.title, is_primary = 1, updated_at = excluded.updated_at`,
    [chatId, grambox.title, JSON.stringify(grambox.allowedUserIds ?? []), nowIso],
  )
  await cfD1Query(
    accountId,
    cfToken,
    dbId,
    `INSERT INTO topics (chat_id, thread_id, slug, name, icon_color, closed, created_at, updated_at)
     VALUES (?1, 0, 'general', 'General', NULL, 0, ?2, ?2)
     ON CONFLICT(chat_id, thread_id) DO NOTHING`,
    [chatId, nowIso],
  )
  const resolvedTopics = await syncTopics({ botToken, chatId, accountId, cfToken, dbId, existingMap, nowIso })
  await tgCall(
    botToken,
    'setWebhook',
    {
      url: webhookUrl,
      secret_token: webhookSecret,
      allowed_updates: ['message', 'edited_message', 'message_reaction'],
      drop_pending_updates: false,
    },
    Schema.decodeUnknownSync(Schema.Boolean),
  )
  console.log(`Webhook registered: ${webhookUrl}`)
  console.log(`Topics map: ${JSON.stringify(resolvedTopics)}`)
  const origin = new URL(webhookUrl).origin
  console.log(
    `\nAdd to .mcp.json:\n${JSON.stringify({ mcpServers: { grambox: { type: 'http', url: `${origin}/mcp` } } }, null, 2)}`,
  )
}

await main()
