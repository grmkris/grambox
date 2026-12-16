/** Lean Ops & Settings modal: Bot/Webhook health, Notify Bearer Tokens, Passkeys, and Connected OAuth MCP Apps. */
import { Button } from '@effect/ui-kit'
import { AppMessage, type AppModel, type OpsTab } from '../AppModel.ts'
import type { GramH } from './Sidebar.ts'

const TABS: ReadonlyArray<{ readonly id: OpsTab; readonly label: string }> = [
  { id: 'webhook', label: 'Webhook & MCP' },
  { id: 'tokens', label: 'Notify Tokens' },
  { id: 'passkeys', label: 'Passkeys' },
  { id: 'apps', label: 'Connected Apps' },
]

const renderWebhookTab = (h: GramH, model: AppModel) => {
  const status = model.webhookStatus
  const mcpConfig = JSON.stringify(
    { mcpServers: { grambox: { type: 'http', url: model.me?.mcpUrl ?? 'https://tg.example.com/mcp' } } },
    null,
    2,
  )
  return h.div
    .class('space-y-4 text-xs')
    .children(
      h.div
        .class('rounded-xl border border-border bg-canvas p-4 space-y-2')
        .children(
          h.div
            .class('flex items-center justify-between')
            .children(
              h.span.class('font-semibold text-ink').children('Telegram Bot & Webhook'),
              h.span
                .class(
                  `rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                    status?.ok === true ? 'bg-ok-soft text-ok' : 'bg-warn-soft text-warn'
                  }`,
                )
                .children(status === null ? 'Loading…' : status.ok ? 'Webhook Active' : 'Not Synced'),
            ),
          status !== null &&
            h.div
              .class('space-y-1 font-mono text-[11px] text-ink-muted')
              .children(
                h.div.children(`Bot: ${status.botUsername === null ? '(unavailable)' : `@${status.botUsername}`}`),
                h.div.children(`Chat ID: ${status.chatId || '(not configured)'}`),
                h.div.children(`Webhook URL: ${status.webhookUrl || '(none)'}`),
                h.div.children(`Pending updates: ${status.pendingUpdateCount}`),
                status.lastErrorMessage !== null &&
                  h.div.class('text-danger').children(`Last error: ${status.lastErrorMessage}`),
              ),
          Button(h, { onPress: AppMessage.ClickedSyncWebhook() })
            .prop('disabled', model.busy)
            .class(
              'rounded-xl bg-accent px-3.5 py-2 text-xs font-semibold text-white hover:bg-accent-hover disabled:opacity-50 cursor-pointer',
            )
            .children('Register / Sync Webhook'),
        ),
      h.div
        .class('space-y-1.5')
        .children(
          h.div.class('font-semibold text-ink').children('MCP Client Config (.mcp.json)'),
          h.pre
            .class('overflow-x-auto rounded-xl border border-border bg-canvas p-3 font-mono text-[11px] text-ink')
            .children(mcpConfig),
        ),
    )
}

const renderTokensTab = (h: GramH, model: AppModel) =>
  h.div.class('space-y-4 text-xs').children(
    h.form
      .class('grid grid-cols-1 gap-2 rounded-xl border border-border bg-canvas p-3 sm:grid-cols-3')
      .on('submit', AppMessage.SubmittedCreateToken(), { preventDefault: true })
      .children(
        h.input
          .attr('type', 'text')
          .attr('required', '')
          .attr('placeholder', 'Name (e.g. postbox-alerts)')
          .prop('value', model.newTokenName)
          .class('rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs text-ink')
          .on('input', (ev) => AppMessage.ChangedNewTokenField({ field: 'name', value: ev.value })),
        h.input
          .attr('type', 'text')
          .attr('placeholder', 'Topics (* or payments,stats)')
          .prop('value', model.newTokenTopics)
          .class('rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs text-ink')
          .on('input', (ev) => AppMessage.ChangedNewTokenField({ field: 'topics', value: ev.value })),
        h.button
          .attr('type', 'submit')
          .prop('disabled', model.busy)
          .class(
            'rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-white hover:bg-accent-hover disabled:opacity-50 cursor-pointer',
          )
          .children('Create notify token'),
      ),
    model.revealedToken !== null &&
      h.div
        .class('rounded-xl border border-ok/40 bg-ok-soft p-3 space-y-1')
        .children(
          h.div.class('font-semibold text-ok').children('Copy this token now (shown once):'),
          h.code.class('block break-all font-mono text-[11px] text-ink').children(model.revealedToken),
        ),
    h.div.class('space-y-2').children(
      ...model.notifyTokens.map((tok) =>
        h.div.class('flex items-center justify-between rounded-xl border border-border bg-surface px-3 py-2').children(
          h.div
            .class('space-y-0.5')
            .children(
              h.div.class('font-semibold text-ink').children(`${tok.name} (${tok.tokenPrefix}…)`),
              h.div
                .class('text-[11px] text-ink-muted')
                .children(`Topics: ${tok.allowedTopics.join(', ')}${tok.revokedAt !== null ? ' · REVOKED' : ''}`),
            ),
          tok.revokedAt === null &&
            Button(h, { onPress: AppMessage.ClickedRevokeToken({ id: tok.id }) })
              .class('rounded-lg border border-danger/30 px-2.5 py-1 text-[11px] text-danger cursor-pointer')
              .children('Revoke'),
        ),
      ),
    ),
  )

const renderPasskeysTab = (h: GramH, model: AppModel) =>
  h.div.class('space-y-4 text-xs').children(
    h.form
      .class('flex gap-2')
      .on('submit', AppMessage.SubmittedEnrollPasskey(), { preventDefault: true })
      .children(
        h.input
          .attr('type', 'text')
          .attr('placeholder', 'Passkey label (e.g. MacBook Touch ID)')
          .prop('value', model.newPasskeyLabel)
          .class('flex-1 rounded-xl border border-border bg-canvas px-3 py-1.5 text-xs text-ink')
          .on('input', (ev) => AppMessage.ChangedPasskeyLabel({ value: ev.value })),
        h.button
          .attr('type', 'submit')
          .prop('disabled', model.busy)
          .class(
            'rounded-xl bg-accent px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-accent-hover cursor-pointer',
          )
          .children('Add passkey'),
      ),
    h.div.class('space-y-2').children(
      ...model.passkeys.map((pk) =>
        h.div.class('flex items-center justify-between rounded-xl border border-border bg-surface px-3 py-2').children(
          h.div.children(
            h.div.class('font-semibold text-ink').children(pk.name || 'Passkey'),
            h.div.class('text-[11px] text-ink-muted').children(`Added ${pk.createdAt.slice(0, 10)}`),
          ),
          Button(h, { onPress: AppMessage.ClickedRemovePasskey({ credentialId: pk.credentialId }) })
            .class('rounded-lg border border-danger/30 px-2.5 py-1 text-[11px] text-danger cursor-pointer')
            .children('Remove'),
        ),
      ),
    ),
  )

const renderAppsTab = (h: GramH, model: AppModel) =>
  h.div.class('space-y-2 text-xs').children(
    model.grants.length === 0
      ? h.div.class('text-ink-muted').children('No active OAuth 2.1 MCP connections.')
      : h.div.class('space-y-2').children(
          ...model.grants.map((grant) =>
            h.div
              .class('flex items-center justify-between rounded-xl border border-border bg-surface px-3 py-2')
              .children(
                h.div
                  .class('space-y-0.5')
                  .children(
                    h.div.class('font-semibold text-ink').children(grant.clientName),
                    h.div
                      .class('text-[11px] text-ink-muted')
                      .children(`Scopes: ${grant.scopes.join(', ')} · Topics: ${grant.allowedTopics.join(', ')}`),
                  ),
                Button(h, { onPress: AppMessage.ClickedRevokeGrant({ grantId: grant.grantId }) })
                  .class('rounded-lg border border-danger/30 px-2.5 py-1 text-[11px] text-danger cursor-pointer')
                  .children('Revoke'),
              ),
          ),
        ),
  )

export const renderOpsModal = (h: GramH, model: AppModel) =>
  h.div.class('fixed inset-0 z-50 grid place-items-center bg-ink/40 p-4').children(
    h.div.class('w-full max-w-2xl rounded-2xl border border-border bg-surface shadow-xl overflow-hidden').children(
      h.div
        .class('flex items-center justify-between border-b border-border px-5 py-3.5')
        .children(
          h.h2.class('text-sm font-bold text-ink').children('Ops, Notify Tokens & MCP'),
          Button(h, { onPress: AppMessage.ClosedOps() })
            .class('rounded-lg border border-border px-2.5 py-1 text-xs text-ink-muted hover:text-ink cursor-pointer')
            .children('Close'),
        ),
      h.div.class('flex gap-1 border-b border-border bg-canvas px-4 py-2').children(
        ...TABS.map((tab) =>
          Button(h, { onPress: AppMessage.SelectedOpsTab({ tab: tab.id }) })
            .class(
              `rounded-lg px-3 py-1.5 text-xs font-semibold cursor-pointer ${
                model.opsTab === tab.id ? 'bg-surface text-accent shadow-xs' : 'text-ink-muted hover:text-ink'
              }`,
            )
            .children(tab.label),
        ),
      ),
      h.div
        .class('max-h-[70vh] overflow-y-auto p-5')
        .children(
          model.opsTab === 'webhook'
            ? renderWebhookTab(h, model)
            : model.opsTab === 'tokens'
              ? renderTokensTab(h, model)
              : model.opsTab === 'passkeys'
                ? renderPasskeysTab(h, model)
                : renderAppsTab(h, model),
        ),
    ),
  )
