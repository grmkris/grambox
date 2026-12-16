/** Cloudflare Worker environment bindings for Grambox (D1 + required R2 + SendEmail + Telegram secrets). */

export interface SendEmailPayload {
  readonly from: string | { readonly email: string; readonly name?: string }
  readonly to: string | ReadonlyArray<string>
  readonly subject: string
  readonly text?: string
  readonly html?: string
}

export interface EmailSenderBinding {
  send(message: SendEmailPayload): Promise<{ readonly messageId: string }>
}

export interface Env {
  readonly DB: D1Database
  readonly BLOBS: R2Bucket
  readonly SEND_EMAIL?: EmailSenderBinding
  readonly ASSETS?: Fetcher
  readonly TITLE: string
  readonly TEAM_EMAILS: string
  readonly NAMES: string
  readonly SESSION_SECRET: string
  readonly SESSION_DAYS: string
  readonly AUTH_EMAIL_FROM: string
  readonly TELEGRAM_BOT_TOKEN: string
  readonly TELEGRAM_WEBHOOK_SECRET: string
  readonly PRIMARY_CHAT_ID: string
  readonly ALLOWED_USER_IDS: string
  readonly SEED_TOPICS_JSON: string
  readonly MAX_POSTS_PER_HOUR: string
  readonly MAX_MIRROR_BYTES: string
}
