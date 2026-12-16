/** Root `@effect/ui` Grambox Lean Ops & Archive SPA. */
import { Html } from '@effect/ui/html'
import { AppMessage, AppModel, initialModel } from './AppModel.ts'
import {
  CreateNotifyTokenCmd,
  EnrollPasskeyCmd,
  LoadGrantsCmd,
  LoadMeCmd,
  LoadMessagesCmd,
  LoadNotifyTokensCmd,
  LoadPasskeysCmd,
  LoadTopicsCmd,
  LoadWebhookStatusCmd,
  LogoutCmd,
  RemovePasskeyCmd,
  RequestEmailCodeCmd,
  RevokeGrantCmd,
  RevokeNotifyTokenCmd,
  SetStatusCmd,
  SignInPasskeyCmd,
  SyncWebhookCmd,
  VerifyEmailCodeCmd,
} from './Commands.ts'
import { renderFeedView } from './views/FeedView.ts'
import { renderLoginView } from './views/LoginView.ts'
import { renderOpsModal } from './views/OpsModal.ts'
import { renderSidebar } from './views/Sidebar.ts'

const reloadFeed = (model: AppModel) =>
  LoadMessagesCmd.make({
    topic: model.selectedTopic,
    openOnly: model.openOnly,
    hasMediaOnly: model.hasMediaOnly,
    query: model.searchQuery,
  })

const bootstrapCommands = (model: AppModel) => [LoadMeCmd.make({}), LoadTopicsCmd.make({}), reloadFeed(model)]

export const App = Html.component({
  name: 'GramboxApp',
  model: AppModel,
  message: AppMessage,
}).make({
  init: ($) => {
    const model = initialModel()
    return $.set(model).run(...bootstrapCommands(model))
  },

  update: {
    RequiredAuth: ($) => $.evolve({ authRequired: true, loading: false, busy: false, error: null }),
    ChangedLoginField: ($, { field, value }) =>
      $.evolve(field === 'email' ? { loginEmail: value } : { loginCode: value }),
    SubmittedEmailRequest: ($) =>
      $.evolve({ busy: true, error: null }).run(RequestEmailCodeCmd.make({ email: $.model.loginEmail })),
    EmailCodeSent: ($) => $.evolve({ busy: false, loginCodeSent: true, error: null }),
    SubmittedEmailVerify: ($) =>
      $.evolve({ busy: true, error: null }).run(
        VerifyEmailCodeCmd.make({ email: $.model.loginEmail, code: $.model.loginCode }),
      ),
    ClickedPasskeySignIn: ($) => $.evolve({ busy: true, error: null }).run(SignInPasskeyCmd.make({})),
    SignedIn: ($) =>
      $.evolve({
        authRequired: false,
        busy: false,
        loading: true,
        loginCode: '',
        loginCodeSent: false,
        error: null,
      }).run(...bootstrapCommands($.model)),
    ClickedLogout: ($) => $.evolve({ busy: true }).run(LogoutCmd.make({})),
    LoggedOut: ($) => $.set({ ...initialModel(), authRequired: true, loading: false }),
    LoadedMe: ($, { me }) => $.evolve({ me, authRequired: false }),
    LoadedTopics: ($, { topics }) => $.evolve({ topics: [...topics] }),
    LoadedMessages: ($, { messages }) => $.evolve({ messages: [...messages], loading: false, busy: false }),
    SelectedTopic: ($, { slug }) => {
      const next = { ...$.model, selectedTopic: slug, searchQuery: '', loading: true }
      return $.set(next).run(reloadFeed(next))
    },
    ToggledOpenOnly: ($) => {
      const next = { ...$.model, openOnly: !$.model.openOnly, loading: true }
      return $.set(next).run(reloadFeed(next))
    },
    ToggledHasMediaOnly: ($) => {
      const next = { ...$.model, hasMediaOnly: !$.model.hasMediaOnly, loading: true }
      return $.set(next).run(reloadFeed(next))
    },
    ChangedSearch: ($, { value }) => $.evolve({ searchQuery: value }),
    SubmittedSearch: ($) => $.evolve({ loading: true }).run(reloadFeed($.model)),
    ClickedRefresh: ($) => $.evolve({ loading: true }).run(LoadTopicsCmd.make({}), reloadFeed($.model)),
    ClickedToggleStatus: ($, { messageId, status }) =>
      $.evolve({ busy: true }).run(SetStatusCmd.make({ messageId, status })),
    StatusUpdated: ($) => $.evolve({ busy: false }).run(LoadTopicsCmd.make({}), reloadFeed($.model)),
    OpenedOps: ($, { tab }) =>
      $.evolve({ opsOpen: true, opsTab: tab, revealedToken: null }).run(
        LoadWebhookStatusCmd.make({}),
        LoadNotifyTokensCmd.make({}),
        LoadPasskeysCmd.make({}),
        LoadGrantsCmd.make({}),
      ),
    ClosedOps: ($) => $.evolve({ opsOpen: false, revealedToken: null }),
    SelectedOpsTab: ($, { tab }) => $.evolve({ opsTab: tab }),
    LoadedWebhookStatus: ($, { status }) => $.evolve({ webhookStatus: status, busy: false }),
    ClickedSyncWebhook: ($) => $.evolve({ busy: true, error: null }).run(SyncWebhookCmd.make({})),
    WebhookSynced: ($, { webhookUrl }) =>
      $.evolve({ busy: false, toast: `Webhook synced to ${webhookUrl}` }).run(LoadWebhookStatusCmd.make({})),
    LoadedNotifyTokens: ($, { tokens }) => $.evolve({ notifyTokens: [...tokens], busy: false }),
    ChangedNewTokenField: ($, { field, value }) =>
      $.evolve(field === 'name' ? { newTokenName: value } : { newTokenTopics: value }),
    SubmittedCreateToken: ($) =>
      $.evolve({ busy: true, error: null }).run(
        CreateNotifyTokenCmd.make({ name: $.model.newTokenName, topicsCsv: $.model.newTokenTopics }),
      ),
    CreatedNotifyToken: ($, { token }) =>
      $.evolve({ busy: false, newTokenName: '', revealedToken: token }).run(LoadNotifyTokensCmd.make({})),
    ClickedRevokeToken: ($, { id }) => $.evolve({ busy: true }).run(RevokeNotifyTokenCmd.make({ id })),
    LoadedPasskeys: ($, { passkeys }) => $.evolve({ passkeys: [...passkeys], newPasskeyLabel: '', busy: false }),
    ChangedPasskeyLabel: ($, { value }) => $.evolve({ newPasskeyLabel: value }),
    SubmittedEnrollPasskey: ($) =>
      $.evolve({ busy: true, error: null }).run(EnrollPasskeyCmd.make({ label: $.model.newPasskeyLabel })),
    ClickedRemovePasskey: ($, { credentialId }) =>
      $.evolve({ busy: true }).run(RemovePasskeyCmd.make({ credentialId })),
    LoadedGrants: ($, { grants }) => $.evolve({ grants: [...grants], busy: false }),
    ClickedRevokeGrant: ($, { grantId }) => $.evolve({ busy: true }).run(RevokeGrantCmd.make({ grantId })),
    DismissedBanner: ($) => $.evolve({ error: null, toast: null }),
    FailedAction: ($, { message }) => $.evolve({ busy: false, loading: false, error: message }),
  },

  view: (h, model) => {
    if (model.authRequired) return renderLoginView(h, model)
    return h.div
      .class('flex h-full w-full overflow-hidden bg-canvas text-ink')
      .children(renderSidebar(h, model), renderFeedView(h, model), model.opsOpen && renderOpsModal(h, model))
  },
})
