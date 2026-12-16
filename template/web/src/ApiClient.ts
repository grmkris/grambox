/** Strictly decoded REST client for the Grambox Web SPA. */
import { Option, Schema } from 'effect'
import { authCsrf } from '../../src/AuthContract.ts'
import {
  MessageViewSchema,
  NotifyTokenViewSchema,
  OAuthGrantViewSchema,
  TopicViewSchema,
  WebhookStatusViewSchema,
} from '../../src/Model.ts'

export class UnauthorizedError extends Schema.TaggedError<UnauthorizedError>()('UnauthorizedError', {
  detail: Schema.optional(Schema.String),
}) {}

export const MeResponseSchema = Schema.Struct({
  title: Schema.String,
  user: Schema.Struct({ email: Schema.String, name: Schema.String }),
  primaryChatId: Schema.String,
  mcpUrl: Schema.String,
  notifyUrl: Schema.String,
})

const TopicsResponseSchema = Schema.Struct({ topics: Schema.Array(TopicViewSchema) })
const MessagesResponseSchema = Schema.Struct({ messages: Schema.Array(MessageViewSchema) })
const TokensResponseSchema = Schema.Struct({ tokens: Schema.Array(NotifyTokenViewSchema) })
const CreatedTokenResponseSchema = Schema.Struct({ token: Schema.String, record: NotifyTokenViewSchema })
const GrantsResponseSchema = Schema.Struct({ grants: Schema.Array(OAuthGrantViewSchema) })
const OkSchema = Schema.Struct({ ok: Schema.Boolean })
const SyncWebhookSchema = Schema.Struct({ ok: Schema.Boolean, webhookUrl: Schema.String })
const UpdatedSchema = Schema.Struct({ updated: Schema.Int })
const ErrorBodySchema = Schema.Struct({ error: Schema.String, detail: Schema.optional(Schema.String) })

const decodeError = Schema.decodeUnknownOption(ErrorBodySchema)

const requestJson = async <A>(
  url: string,
  decode: (input: unknown) => Option.Option<A>,
  init?: RequestInit,
): Promise<A> => {
  const headers = new Headers(init?.headers)
  headers.set(authCsrf.header, authCsrf.value)
  if (init?.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json')
  const response = await fetch(url, { ...init, headers })
  const rawText = await response.text()
  const raw: unknown = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(rawText))
  const err = Option.getOrUndefined(decodeError(raw))
  if (response.status === 401) {
    throw new UnauthorizedError(err === undefined ? {} : { detail: err.detail ?? err.error })
  }
  if (!response.ok) {
    throw new Error(err === undefined ? `Request failed (${response.status})` : (err.detail ?? err.error))
  }
  const parsed = decode(raw)
  if (Option.isNone(parsed)) throw new Error('Unexpected response shape from server')
  return parsed.value
}

export const ApiClient = {
  getMe: () => requestJson('/api/me', Schema.decodeUnknownOption(MeResponseSchema)),
  listTopics: () => requestJson('/api/topics', Schema.decodeUnknownOption(TopicsResponseSchema)),
  listMessages: (params: {
    readonly topic: string
    readonly openOnly: boolean
    readonly hasMediaOnly: boolean
    readonly query: string
  }) => {
    const qs = new URLSearchParams()
    if (params.query.trim() !== '') {
      qs.set('q', params.query.trim())
    } else {
      if (params.topic !== 'all') qs.set('topic', params.topic)
      if (params.openOnly) qs.set('status', 'open')
      if (params.hasMediaOnly) qs.set('hasMedia', '1')
    }
    qs.set('limit', '80')
    return requestJson(`/api/messages?${qs.toString()}`, Schema.decodeUnknownOption(MessagesResponseSchema))
  },
  setMessageStatus: (messageIds: ReadonlyArray<string>, status: 'open' | 'addressed', note?: string) =>
    requestJson('/api/messages/status', Schema.decodeUnknownOption(UpdatedSchema), {
      method: 'POST',
      body: JSON.stringify({ messageIds, status, ...(note === undefined ? {} : { note }) }),
    }),
  getWebhookStatus: () => requestJson('/api/webhook/status', Schema.decodeUnknownOption(WebhookStatusViewSchema)),
  syncWebhook: () =>
    requestJson('/api/webhook/sync', Schema.decodeUnknownOption(SyncWebhookSchema), { method: 'POST' }),
  listNotifyTokens: () => requestJson('/api/notify-tokens', Schema.decodeUnknownOption(TokensResponseSchema)),
  createNotifyToken: (name: string, allowedTopics: ReadonlyArray<string>) =>
    requestJson('/api/notify-tokens', Schema.decodeUnknownOption(CreatedTokenResponseSchema), {
      method: 'POST',
      body: JSON.stringify({ name, allowedTopics }),
    }),
  revokeNotifyToken: (id: string) =>
    requestJson(`/api/notify-tokens/${encodeURIComponent(id)}`, Schema.decodeUnknownOption(OkSchema), {
      method: 'DELETE',
    }),
  listOAuthGrants: () => requestJson('/api/oauth/grants', Schema.decodeUnknownOption(GrantsResponseSchema)),
  revokeOAuthGrant: (grantId: string) =>
    requestJson(`/api/oauth/grants/${encodeURIComponent(grantId)}`, Schema.decodeUnknownOption(OkSchema), {
      method: 'DELETE',
    }),
  requestEmailCode: (email: string) =>
    requestJson('/api/auth/email/request', Schema.decodeUnknownOption(OkSchema), {
      method: 'POST',
      body: JSON.stringify({ email }),
    }),
  verifyEmailCode: (email: string, code: string) =>
    requestJson('/api/auth/email/verify', Schema.decodeUnknownOption(OkSchema), {
      method: 'POST',
      body: JSON.stringify({ email, code }),
    }),
  logout: () => requestJson('/api/auth/logout', Schema.decodeUnknownOption(OkSchema), { method: 'POST' }),
}
