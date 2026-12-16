/** `@effect/ui` Commands for the Grambox Web SPA. */
import { Command } from '@effect/ui'
import { Effect, Option, Schema } from 'effect'
import { MessageStatusSchema } from '../../src/Model.ts'
import { ApiClient, UnauthorizedError } from './ApiClient.ts'
import { AppMessage } from './AppModel.ts'
import { enrollPasskey, listPasskeys, removePasskey, signInWithPasskey } from './PasskeyClient.ts'

const ErrorShapeSchema = Schema.Struct({
  detail: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
})
const decodeErrorShape = Schema.decodeUnknownOption(ErrorShapeSchema)

const errMsg = (cause: unknown): string => {
  if (cause instanceof Error && cause.message.trim() !== '') return cause.message
  const shape = Option.getOrUndefined(decodeErrorShape(cause))
  const detail = shape?.detail ?? shape?.reason ?? shape?.error
  if (detail !== undefined && detail.trim() !== '') return detail.trim()
  const raw = String(cause).trim()
  return raw === '' || raw === '[object Object]' ? 'Request failed. Please try again.' : raw
}

const mapError = (cause: unknown): AppMessage =>
  Schema.is(UnauthorizedError)(cause) ? AppMessage.RequiredAuth() : AppMessage.FailedAction({ message: errMsg(cause) })

const runApi = <A>(run: () => Promise<A>, onSuccess: (value: A) => AppMessage) =>
  Effect.tryPromise({ try: run, catch: mapError }).pipe(Effect.match({ onSuccess, onFailure: (msg) => msg }))

export const LoadMeCmd = Command.make('LoadMeCmd', { args: {} }, () =>
  runApi(
    () => ApiClient.getMe(),
    (me) => AppMessage.LoadedMe({ me }),
  ),
)

export const LoadTopicsCmd = Command.make('LoadTopicsCmd', { args: {} }, () =>
  runApi(
    () => ApiClient.listTopics(),
    ({ topics }) => AppMessage.LoadedTopics({ topics: [...topics] }),
  ),
)

export const LoadMessagesCmd = Command.make(
  'LoadMessagesCmd',
  {
    args: {
      topic: Schema.String,
      openOnly: Schema.Boolean,
      hasMediaOnly: Schema.Boolean,
      query: Schema.String,
    },
  },
  (args) =>
    runApi(
      () => ApiClient.listMessages(args),
      ({ messages }) => AppMessage.LoadedMessages({ messages: [...messages] }),
    ),
)

export const SetStatusCmd = Command.make(
  'SetStatusCmd',
  { args: { messageId: Schema.String, status: MessageStatusSchema } },
  ({ messageId, status }) =>
    runApi(
      () => ApiClient.setMessageStatus([messageId], status),
      () => AppMessage.StatusUpdated(),
    ),
)

export const LoadWebhookStatusCmd = Command.make('LoadWebhookStatusCmd', { args: {} }, () =>
  runApi(
    () => ApiClient.getWebhookStatus(),
    (status) => AppMessage.LoadedWebhookStatus({ status }),
  ),
)

export const SyncWebhookCmd = Command.make('SyncWebhookCmd', { args: {} }, () =>
  runApi(
    () => ApiClient.syncWebhook(),
    ({ webhookUrl }) => AppMessage.WebhookSynced({ webhookUrl }),
  ),
)

export const LoadNotifyTokensCmd = Command.make('LoadNotifyTokensCmd', { args: {} }, () =>
  runApi(
    () => ApiClient.listNotifyTokens(),
    ({ tokens }) => AppMessage.LoadedNotifyTokens({ tokens: [...tokens] }),
  ),
)

export const CreateNotifyTokenCmd = Command.make(
  'CreateNotifyTokenCmd',
  { args: { name: Schema.String, topicsCsv: Schema.String } },
  ({ name, topicsCsv }) => {
    const topics = topicsCsv
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t !== '')
    return runApi(
      () => ApiClient.createNotifyToken(name, topics.length === 0 ? ['*'] : topics),
      ({ token }) => AppMessage.CreatedNotifyToken({ token }),
    )
  },
)

export const RevokeNotifyTokenCmd = Command.make('RevokeNotifyTokenCmd', { args: { id: Schema.String } }, ({ id }) =>
  runApi(
    () => ApiClient.revokeNotifyToken(id).then(() => ApiClient.listNotifyTokens()),
    ({ tokens }) => AppMessage.LoadedNotifyTokens({ tokens: [...tokens] }),
  ),
)

export const LoadPasskeysCmd = Command.make('LoadPasskeysCmd', { args: {} }, () =>
  runApi(
    () => listPasskeys(),
    (passkeys) => AppMessage.LoadedPasskeys({ passkeys }),
  ),
)

export const EnrollPasskeyCmd = Command.make('EnrollPasskeyCmd', { args: { label: Schema.String } }, ({ label }) =>
  runApi(
    () => enrollPasskey(label).then(() => listPasskeys()),
    (passkeys) => AppMessage.LoadedPasskeys({ passkeys }),
  ),
)

export const RemovePasskeyCmd = Command.make(
  'RemovePasskeyCmd',
  { args: { credentialId: Schema.String } },
  ({ credentialId }) =>
    runApi(
      () => removePasskey(credentialId).then(() => listPasskeys()),
      (passkeys) => AppMessage.LoadedPasskeys({ passkeys }),
    ),
)

export const LoadGrantsCmd = Command.make('LoadGrantsCmd', { args: {} }, () =>
  runApi(
    () => ApiClient.listOAuthGrants(),
    ({ grants }) => AppMessage.LoadedGrants({ grants: [...grants] }),
  ),
)

export const RevokeGrantCmd = Command.make('RevokeGrantCmd', { args: { grantId: Schema.String } }, ({ grantId }) =>
  runApi(
    () => ApiClient.revokeOAuthGrant(grantId).then(() => ApiClient.listOAuthGrants()),
    ({ grants }) => AppMessage.LoadedGrants({ grants: [...grants] }),
  ),
)

export const RequestEmailCodeCmd = Command.make(
  'RequestEmailCodeCmd',
  { args: { email: Schema.String } },
  ({ email }) =>
    runApi(
      () => ApiClient.requestEmailCode(email),
      () => AppMessage.EmailCodeSent(),
    ),
)

export const VerifyEmailCodeCmd = Command.make(
  'VerifyEmailCodeCmd',
  { args: { email: Schema.String, code: Schema.String } },
  ({ email, code }) =>
    runApi(
      () => ApiClient.verifyEmailCode(email, code),
      () => AppMessage.SignedIn(),
    ),
)

export const SignInPasskeyCmd = Command.make('SignInPasskeyCmd', { args: {} }, () =>
  runApi(
    () => signInWithPasskey(),
    () => AppMessage.SignedIn(),
  ),
)

export const LogoutCmd = Command.make('LogoutCmd', { args: {} }, () =>
  runApi(
    () => ApiClient.logout(),
    () => AppMessage.LoggedOut(),
  ),
)
