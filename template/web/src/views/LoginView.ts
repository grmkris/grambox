/** Sign-in view powered by `@yielded/auth`: WebAuthn Passkeys + 6-digit Email OTP code. */
import { Button } from '@effect/ui-kit'
import { AppMessage, type AppModel } from '../AppModel.ts'
import type { GramH } from './Sidebar.ts'

const renderEmailRequestForm = (h: GramH, model: AppModel) =>
  h.form
    .class('space-y-3')
    .on('submit', AppMessage.SubmittedEmailRequest(), { preventDefault: true })
    .children(
      h.label.class('block space-y-1').children(
        h.span.class('text-xs font-semibold text-ink-muted').children('Team email'),
        h.input
          .attr('type', 'email')
          .attr('required', '')
          .attr('autocomplete', 'email')
          .attr('placeholder', 'you@domain.com')
          .prop('value', model.loginEmail)
          .class('w-full rounded-xl border border-border bg-canvas px-3 py-2 text-sm text-ink')
          .on('input', (ev) => AppMessage.ChangedLoginField({ field: 'email', value: ev.value })),
      ),
      h.button
        .attr('type', 'submit')
        .prop('disabled', model.busy)
        .class(
          'w-full rounded-xl border border-border bg-surface-subtle px-4 py-2 text-xs font-semibold text-ink hover:bg-canvas disabled:opacity-50 cursor-pointer',
        )
        .children('Send 6-digit code'),
    )

const renderEmailVerifyForm = (h: GramH, model: AppModel) =>
  h.form
    .class('space-y-3')
    .on('submit', AppMessage.SubmittedEmailVerify(), { preventDefault: true })
    .children(
      h.div
        .class('text-xs text-ink-muted')
        .children(`Code sent to ${model.loginEmail}. Check your inbox and enter the 6 digits below.`),
      h.label.class('block space-y-1').children(
        h.span.class('text-xs font-semibold text-ink-muted').children('6-digit code'),
        h.input
          .attr('type', 'text')
          .attr('inputmode', 'numeric')
          .attr('autocomplete', 'one-time-code')
          .attr('required', '')
          .attr('placeholder', '123456')
          .prop('value', model.loginCode)
          .class(
            'w-full rounded-xl border border-border bg-canvas px-3 py-2 font-mono text-center text-base tracking-widest text-ink',
          )
          .on('input', (ev) => AppMessage.ChangedLoginField({ field: 'code', value: ev.value })),
      ),
      h.div.class('flex gap-2').children(
        Button(h, { onPress: AppMessage.ChangedLoginField({ field: 'code', value: '' }) })
          .class(
            'rounded-xl border border-border px-3 py-2 text-xs font-medium text-ink-muted hover:text-ink cursor-pointer',
          )
          .children('Clear'),
        h.button
          .attr('type', 'submit')
          .prop('disabled', model.busy)
          .class(
            'flex-1 rounded-xl bg-accent px-4 py-2 text-xs font-semibold text-white hover:bg-accent-hover disabled:opacity-50 cursor-pointer',
          )
          .children(model.busy ? 'Verifying…' : 'Verify & sign in'),
      ),
    )

export const renderLoginView = (h: GramH, model: AppModel) =>
  h.main.class('grid min-h-full place-items-center bg-canvas p-6 text-ink').children(
    h.div.class('w-full max-w-sm rounded-2xl border border-border bg-surface p-6 shadow-sm space-y-5').children(
      h.div
        .class('space-y-1')
        .children(
          h.h1
            .class('text-lg font-bold tracking-tight text-ink')
            .children(
              `Sign in to ${typeof document !== 'undefined' && document.title.trim() !== '' ? document.title : 'Grambox'}`,
            ),
          h.p
            .class('text-xs text-ink-muted')
            .children('Use a registered passkey or receive a 6-digit sign-in code at your team email.'),
        ),
      model.error !== null &&
        model.error.trim() !== '' &&
        h.div
          .class('rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-xs font-medium text-danger')
          .children(model.error),
      Button(h, { onPress: AppMessage.ClickedPasskeySignIn() })
        .prop('disabled', model.busy)
        .class(
          'flex w-full items-center justify-center rounded-xl bg-accent px-4 py-2.5 text-sm font-semibold text-white hover:bg-accent-hover disabled:opacity-50 cursor-pointer',
        )
        .children(model.busy ? 'Working…' : 'Sign in with Passkey'),
      h.div
        .class('flex items-center gap-2 text-[11px] text-ink-muted')
        .children(
          h.span.class('h-px flex-1 bg-border'),
          h.span.children('or email code'),
          h.span.class('h-px flex-1 bg-border'),
        ),
      !model.loginCodeSent ? renderEmailRequestForm(h, model) : renderEmailVerifyForm(h, model),
    ),
  )
