/**
 * Script-free OAuth 2.1 consent HTML & stylesheet served on `'self'` (compliant with `@yielded/auth`'s strict
 * `default-src 'none'; style-src 'self'` CSP). Lets the user choose BOTH capabilities (`tg:read`, `tg:post`,
 * `tg:admin`) AND per-topic restrictions (`*` vs selected forum topics).
 */
import type { OAuthServer } from '@yielded/auth'
import { escapeHtml } from './Http.ts'
import type { McpScope, TopicView } from './Model.ts'

export const CONSENT_CSS_PATH = '/oauth/mcp/consent.css'

export const CONSENT_CSS = `
:root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: #0b0c0f; color: #eceef2; }
@media (prefers-color-scheme: light) { body { background: #f5f6f8; color: #16181d; } }
main { width: 100%; max-width: 520px; border-radius: 14px; border: 1px solid rgba(128,128,128,.24); background: rgba(128,128,128,.06); padding: 28px; }
h1 { margin: 0 0 6px; font-size: 20px; line-height: 1.25; }
p.sub { margin: 0 0 18px; font-size: 13px; opacity: .78; line-height: 1.45; }
.badge { display: inline-block; font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid rgba(128,128,128,.3); margin-bottom: 12px; opacity: .85; }
fieldset { border: 1px solid rgba(128,128,128,.24); border-radius: 10px; padding: 12px 14px; margin: 0 0 14px; }
legend { font-size: 12px; font-weight: 600; padding: 0 6px; opacity: .82; }
label.opt { display: flex; gap: 10px; align-items: flex-start; padding: 6px 0; cursor: pointer; font-size: 13px; }
label.opt input { margin-top: 2px; }
.desc { display: block; font-size: 12px; opacity: .72; margin-top: 2px; }
.warn { color: #f59e0b; }
.meta { font-size: 12px; opacity: .72; margin: 12px 0 18px; word-break: break-all; }
.actions { display: flex; gap: 10px; justify-content: flex-end; }
button { font: inherit; font-size: 13px; font-weight: 600; padding: 9px 16px; border-radius: 8px; border: 1px solid rgba(128,128,128,.35); cursor: pointer; background: transparent; color: inherit; }
button.primary { background: #0284c7; border-color: #0284c7; color: #fff; }
`.trim()

interface ScopeSpec {
  readonly scope: McpScope
  readonly title: string
  readonly description: string
  readonly defaultChecked: boolean
  readonly caution?: boolean
}

const SCOPE_SPECS: ReadonlyArray<ScopeSpec> = [
  {
    scope: 'tg:read',
    title: 'Read topics, messages, search & media',
    description: 'List topics, read messages, run FTS5 search, and fetch mirrored photos/voice notes/videos.',
    defaultChecked: true,
  },
  {
    scope: 'tg:post',
    title: 'Post messages & mark feedback addressed',
    description: 'Send messages/media into allowed Telegram topics and mark archived items as addressed.',
    defaultChecked: true,
  },
  {
    scope: 'tg:admin',
    title: 'Manage Telegram forum topics',
    description: 'Create, rename, close, or reopen forum topics in the connected supergroup.',
    defaultChecked: false,
    caution: true,
  },
]

const renderScopeItem = (spec: ScopeSpec, requested: ReadonlySet<string>): string => {
  if (!requested.has(spec.scope)) return ''
  const checked = spec.defaultChecked ? ' checked' : ''
  const warnClass = spec.caution === true ? ' warn' : ''
  return `<label class="opt">
    <input type="checkbox" name="granted_scope" value="${escapeHtml(spec.scope)}"${checked}>
    <span><strong class="${warnClass}">${escapeHtml(spec.title)}</strong><span class="desc">${escapeHtml(spec.description)}</span></span>
  </label>`
}

const renderTopicItem = (topic: TopicView): string =>
  `<label class="opt">
    <input type="checkbox" name="allowed_topic" value="${escapeHtml(topic.slug)}">
    <span><strong>#${escapeHtml(topic.slug)}</strong><span class="desc">${escapeHtml(topic.name)}</span></span>
  </label>`

export const renderConsentPage = (input: {
  readonly title: string
  readonly consent: OAuthServer.Consent
  readonly topics: ReadonlyArray<TopicView>
}): string => {
  const { title, consent, topics } = input
  const requested = new Set(consent.scopes)
  const scopeRows = SCOPE_SPECS.map((s) => renderScopeItem(s, requested)).join('')
  const topicRows = topics.map(renderTopicItem).join('')
  const redirectHost = new URL(consent.redirectUri).host

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Authorize ${escapeHtml(consent.clientName)} — ${escapeHtml(title)}</title>
  <link rel="stylesheet" href="${CONSENT_CSS_PATH}">
</head>
<body>
  <main>
    <span class="badge">${escapeHtml(title)} · OAuth 2.1 MCP</span>
    <h1>Authorize ${escapeHtml(consent.clientName)}?</h1>
    <p class="sub">Signed in as <strong>${escapeHtml(consent.subjectId)}</strong>. Choose exactly which permissions and Telegram topics this agent can access.</p>
    <form method="POST" action="${escapeHtml(consent.action)}">
      <input type="hidden" name="csrf" value="${escapeHtml(consent.csrf)}">
      <fieldset>
        <legend>Permissions</legend>
        ${scopeRows}
      </fieldset>
      <fieldset>
        <legend>Allowed topics</legend>
        <label class="opt">
          <input type="radio" name="topic_mode" value="all" checked>
          <span><strong>All topics (*)</strong><span class="desc">Access every forum topic in this Telegram HQ.</span></span>
        </label>
        <label class="opt">
          <input type="radio" name="topic_mode" value="selected">
          <span><strong>Restrict to selected topics below</strong><span class="desc">Agent can only read, search, or post inside the checked topics.</span></span>
        </label>
        ${topicRows}
      </fieldset>
      <div class="meta">Redirect target: <code>${escapeHtml(redirectHost)}</code> · Client: <code>${escapeHtml(consent.clientId)}</code></div>
      <div class="actions">
        <button type="submit" name="decision" value="deny">Deny</button>
        <button type="submit" name="decision" value="approve" class="primary">Approve access</button>
      </div>
    </form>
  </main>
</body>
</html>`
}
