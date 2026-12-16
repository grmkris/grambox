/** Chronological Telegram archive feed with FTS5 search, inline R2 audio/photo/video players, and triage controls. */
import { Button } from '@effect/ui-kit'
import type { AttachmentView, MessageView } from '../../../src/Model.ts'
import { AppMessage, type AppModel } from '../AppModel.ts'
import type { GramH } from './Sidebar.ts'

const formatSize = (bytes: number): string => {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

const formatTime = (iso: string): string => iso.replace('T', ' ').slice(0, 16)

const renderAttachment = (h: GramH, att: AttachmentView) => {
  if (att.mirrorStatus !== 'ready' || att.url === null) {
    return h.div
      .class('rounded-xl border border-border bg-surface-subtle px-3 py-2 text-xs text-ink-muted')
      .children(
        `${att.kind.toUpperCase()} · ${att.fileName} (${formatSize(att.sizeBytes)}) — ${att.mirrorStatus}${att.mirrorError === '' ? '' : `: ${att.mirrorError}`}`,
      )
  }
  if (att.mimeType.startsWith('image/')) {
    return h.a
      .attr('href', att.url)
      .attr('target', '_blank')
      .attr('rel', 'noreferrer')
      .class('block max-w-md overflow-hidden rounded-xl border border-border bg-canvas')
      .children(
        h.img
          .attr('src', att.url)
          .attr('alt', att.fileName)
          .attr('loading', 'lazy')
          .class('max-h-72 w-auto object-contain'),
      )
  }
  if (att.mimeType.startsWith('audio/')) {
    return h.div
      .class('space-y-1 rounded-xl border border-border bg-canvas px-3 py-2 max-w-md')
      .children(
        h.div
          .class('flex items-center justify-between text-[11px] text-ink-muted')
          .children(
            h.span.children(att.kind === 'voice' ? 'Voice note' : att.fileName),
            h.span.children(`${att.durationSec === null ? '' : `${att.durationSec}s · `}${formatSize(att.sizeBytes)}`),
          ),
        h.audio.attr('controls', '').attr('preload', 'metadata').attr('src', att.url).class('w-full h-9'),
      )
  }
  if (att.mimeType.startsWith('video/')) {
    return h.video
      .attr('controls', '')
      .attr('preload', 'metadata')
      .attr('src', att.url)
      .class('max-h-80 max-w-lg rounded-xl border border-border bg-black')
  }
  return h.a
    .attr('href', att.url)
    .attr('target', '_blank')
    .attr('rel', 'noreferrer')
    .class(
      'inline-flex items-center gap-2 rounded-xl border border-border bg-surface-subtle px-3 py-2 text-xs font-medium text-accent hover:underline',
    )
    .children(`${att.fileName} (${formatSize(att.sizeBytes)})`)
}

const renderMetaPills = (h: GramH, meta: Readonly<Record<string, unknown>>) => {
  const entries = Object.entries(meta)
  if (entries.length === 0) return null
  return h.div.class('flex flex-wrap gap-1.5 pt-1').children(
    ...entries.map(([key, value]) => {
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      if (key === 'url' && typeof value === 'string' && /^https?:\/\//iu.test(value)) {
        return h.a
          .attr('href', value)
          .attr('target', '_blank')
          .attr('rel', 'noreferrer')
          .class(
            'rounded-full border border-accent/30 bg-accent-soft px-2.5 py-0.5 text-[11px] font-medium text-accent hover:underline',
          )
          .children('Open linked item →')
      }
      return h.span
        .class('rounded-full border border-border bg-surface-subtle px-2 py-0.5 font-mono text-[10px] text-ink-muted')
        .children(`${key}: ${text}`)
    }),
  )
}

const renderMessageCard = (h: GramH, msg: MessageView) => {
  const isOpen = msg.status === 'open'
  const nextStatus = isOpen ? 'addressed' : 'open'
  const body = [msg.text, msg.caption].filter((s) => s.trim() !== '').join('\n')
  return h.article
    .class(
      `rounded-2xl border p-4 space-y-2.5 ${
        msg.direction === 'out' ? 'border-border bg-surface-subtle/60' : 'border-border bg-surface'
      }`,
    )
    .children(
      h.div.class('flex flex-wrap items-center justify-between gap-2').children(
        h.div
          .class('flex flex-wrap items-center gap-2 text-xs')
          .children(
            h.span.class('font-semibold text-ink').children(msg.senderName),
            h.span
              .class('rounded-full bg-accent-soft px-2 py-0.5 text-[10px] font-semibold text-accent')
              .children(`#${msg.topicSlug}`),
            msg.direction === 'out' &&
              h.span
                .class('rounded-full bg-surface-subtle px-2 py-0.5 text-[10px] font-medium text-ink-muted')
                .children('outbound'),
            msg.replyToMessageId !== null &&
              h.span.class('text-[11px] text-ink-muted').children(`↩ reply to #${msg.replyToMessageId}`),
            h.span.class('font-mono text-[11px] text-ink-muted').children(formatTime(msg.createdAt)),
          ),
        Button(h, { onPress: AppMessage.ClickedToggleStatus({ messageId: msg.id, status: nextStatus }) })
          .class(
            `rounded-lg border px-2.5 py-1 text-[11px] font-semibold cursor-pointer ${
              isOpen
                ? 'border-warn/30 bg-warn-soft text-warn hover:bg-warn/20'
                : 'border-ok/30 bg-ok-soft text-ok hover:bg-ok/20'
            }`,
          )
          .children(isOpen ? 'Mark addressed' : 'Addressed · Reopen'),
      ),
      body !== '' && h.div.class('whitespace-pre-wrap text-sm leading-relaxed text-ink').children(body),
      msg.attachments.length > 0 &&
        h.div.class('space-y-2').children(...msg.attachments.map((att) => renderAttachment(h, att))),
      msg.statusNote !== '' && h.div.class('text-xs text-ink-muted italic').children(`Note: ${msg.statusNote}`),
      renderMetaPills(h, msg.meta),
    )
}

export const renderFeedView = (h: GramH, model: AppModel) =>
  h.section.class('flex flex-1 flex-col min-w-0 bg-canvas').children(
    h.header.class('flex flex-wrap items-center gap-3 border-b border-border bg-surface px-5 py-3').children(
      h.form
        .class('flex flex-1 min-w-60 items-center gap-2')
        .on('submit', AppMessage.SubmittedSearch(), { preventDefault: true })
        .children(
          h.input
            .attr('type', 'search')
            .attr('placeholder', 'Search messages (topic:media from:alex has:media status:open …)')
            .prop('value', model.searchQuery)
            .class('flex-1 rounded-xl border border-border bg-canvas px-3 py-1.5 text-xs text-ink')
            .on('input', (ev) => AppMessage.ChangedSearch({ value: ev.value })),
          h.button
            .attr('type', 'submit')
            .class(
              'rounded-xl bg-accent px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-accent-hover cursor-pointer',
            )
            .children('Search'),
        ),
      Button(h, { onPress: AppMessage.ClickedRefresh() })
        .class(
          'rounded-xl border border-border bg-surface-subtle px-3 py-1.5 text-xs font-medium text-ink hover:bg-canvas cursor-pointer',
        )
        .children(model.loading ? 'Loading…' : 'Refresh'),
    ),
    (model.error !== null || model.toast !== null) &&
      h.div
        .class(
          `flex items-center justify-between px-5 py-2 text-xs font-medium ${
            model.error !== null ? 'bg-danger-soft text-danger' : 'bg-ok-soft text-ok'
          }`,
        )
        .children(
          h.span.children(model.error ?? model.toast ?? ''),
          Button(h, { onPress: AppMessage.DismissedBanner() })
            .class('text-xs underline cursor-pointer')
            .children('Dismiss'),
        ),
    h.div
      .class('flex-1 overflow-y-auto px-5 py-4 space-y-3')
      .children(
        model.messages.length === 0 && !model.loading
          ? h.div
              .class(
                'rounded-2xl border border-dashed border-border bg-surface p-10 text-center text-xs text-ink-muted',
              )
              .children('No archived messages match the current topic or filter yet.')
          : h.div.class('space-y-3').children(...model.messages.map((msg) => renderMessageCard(h, msg))),
      ),
  )
