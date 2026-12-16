/** Left navigation rail: workspace header, topic list with open-count badges, quick filters, and Ops/Sign-out controls. */
import type { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import type { TopicView } from '../../../src/Model.ts'
import { AppMessage, type AppModel } from '../AppModel.ts'

export type GramH = Html.H<AppMessage>

const renderTopicRow = (h: GramH, model: AppModel, topic: TopicView) => {
  const active = model.selectedTopic === topic.slug
  return Button(h, { onPress: AppMessage.SelectedTopic({ slug: topic.slug }) })
    .class(
      `flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs font-medium cursor-pointer transition-colors ${
        active ? 'bg-accent-soft text-accent font-semibold' : 'text-ink hover:bg-surface-subtle'
      }`,
    )
    .children(
      h.span.class('truncate').children(`#${topic.slug}`),
      h.span
        .class('flex items-center gap-1.5 shrink-0')
        .children(
          topic.openCount > 0 &&
            h.span
              .class('rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-semibold text-white')
              .children(String(topic.openCount)),
          h.span.class('text-[11px] text-ink-muted').children(String(topic.messageCount)),
        ),
    )
}

export const renderSidebar = (h: GramH, model: AppModel) => {
  const totalOpen = model.topics.reduce((sum, t) => sum + t.openCount, 0)
  const totalMessages = model.topics.reduce((sum, t) => sum + t.messageCount, 0)
  return h.aside.class('flex w-64 shrink-0 flex-col border-r border-border bg-surface').children(
    h.div
      .class('border-b border-border px-4 py-4 space-y-1')
      .children(
        h.div
          .class('flex items-center justify-between gap-2')
          .children(
            h.h1.class('truncate text-sm font-bold tracking-tight text-ink').children(model.me?.title ?? 'Grambox'),
            h.span.class('rounded-full bg-ok-soft px-2 py-0.5 text-[10px] font-semibold text-ok').children('R2 + MCP'),
          ),
        h.div.class('truncate text-[11px] text-ink-muted').children(model.me?.user.email ?? ''),
      ),
    h.div.class('flex-1 overflow-y-auto px-3 py-3 space-y-4').children(
      h.div.class('space-y-1').children(
        Button(h, { onPress: AppMessage.SelectedTopic({ slug: 'all' }) })
          .class(
            `flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs font-medium cursor-pointer ${
              model.selectedTopic === 'all'
                ? 'bg-accent-soft text-accent font-semibold'
                : 'text-ink hover:bg-surface-subtle'
            }`,
          )
          .children(
            h.span.children('All topics'),
            h.span
              .class('flex items-center gap-1.5')
              .children(
                totalOpen > 0 &&
                  h.span
                    .class('rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-semibold text-white')
                    .children(String(totalOpen)),
                h.span.class('text-[11px] text-ink-muted').children(String(totalMessages)),
              ),
          ),
        ...model.topics.map((topic) => renderTopicRow(h, model, topic)),
      ),
      h.div.class('space-y-1.5 border-t border-border pt-3').children(
        h.div.class('px-2 text-[10px] font-semibold uppercase tracking-wider text-ink-muted').children('Filters'),
        Button(h, { onPress: AppMessage.ToggledOpenOnly() })
          .class(
            `flex w-full items-center justify-between rounded-xl px-3 py-1.5 text-xs cursor-pointer ${
              model.openOnly ? 'bg-warn-soft font-semibold text-warn' : 'text-ink-muted hover:bg-surface-subtle'
            }`,
          )
          .children(h.span.children('Unaddressed only'), h.span.children(model.openOnly ? 'ON' : 'OFF')),
        Button(h, { onPress: AppMessage.ToggledHasMediaOnly() })
          .class(
            `flex w-full items-center justify-between rounded-xl px-3 py-1.5 text-xs cursor-pointer ${
              model.hasMediaOnly ? 'bg-accent-soft font-semibold text-accent' : 'text-ink-muted hover:bg-surface-subtle'
            }`,
          )
          .children(h.span.children('Has voice / media'), h.span.children(model.hasMediaOnly ? 'ON' : 'OFF')),
      ),
    ),
    h.div.class('border-t border-border p-3 space-y-1.5').children(
      Button(h, { onPress: AppMessage.OpenedOps({ tab: 'webhook' }) })
        .class(
          'w-full rounded-xl border border-border bg-surface-subtle px-3 py-2 text-xs font-semibold text-ink hover:bg-canvas cursor-pointer',
        )
        .children('Ops, Tokens & MCP'),
      Button(h, { onPress: AppMessage.ClickedLogout() })
        .class(
          'w-full rounded-xl px-3 py-1.5 text-xs font-medium text-ink-muted hover:bg-surface-subtle hover:text-ink cursor-pointer',
        )
        .children('Sign out'),
    ),
  )
}
