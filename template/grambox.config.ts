/**
 * Single configuration file for a Grambox deployment.
 * No secrets belong here: bot token, webhook secret, session secret, and optional team overrides
 * live in the mode-600 env files referenced by `credentials` and `gramboxEnv`.
 */
interface TopicSeed {
  readonly slug: string
  readonly name: string
  readonly iconColor?: number
}

export interface GramboxConfig {
  /** Stack, Worker, D1 (`<name>-db`), R2 (`<name>-blobs`), and Alchemy state (`<name>-state`) base name. */
  readonly name: string
  readonly title: string
  /** Cloudflare account ID pinned to prevent accidental deploys to the wrong account. */
  readonly account: string
  readonly host: { readonly zone: string; readonly host: string } | undefined
  /** Primary Telegram supergroup chat ID (optional until discovered by `bun run tg:setup`). */
  readonly chatId?: string
  /** Optional allowlist of Telegram numeric user IDs permitted to archive inbound messages (empty = any group member). */
  readonly allowedUserIds?: ReadonlyArray<string>
  /** Initial forum topics created/synced by `bun run tg:setup`. */
  readonly topics: ReadonlyArray<TopicSeed>
  readonly auth: {
    readonly emails: ReadonlyArray<string>
    readonly sessionDays: number
    readonly emailFrom: string
  }
  readonly limits?: {
    readonly maxPostsPerHour?: number
    readonly maxMirrorBytes?: number
  }
  readonly names: Readonly<Record<string, string>>
  readonly stateWorker?: string
  readonly credentials: string
  readonly gramboxEnv: string
}

export const grambox: GramboxConfig = {
  name: 'my-grambox',
  title: 'Team Telegram HQ',
  account: '00000000000000000000000000000000',
  host: undefined,
  topics: [
    { slug: 'payments', name: 'Payments' },
    { slug: 'stats', name: 'Stats' },
    { slug: 'media', name: 'Media' },
    { slug: 'features', name: 'Features' },
    { slug: 'brainstorm', name: 'Brainstorm' },
  ],
  auth: {
    emails: ['owner@example.com'],
    sessionDays: 30,
    emailFrom: 'noreply@example.com',
  },
  limits: {
    maxPostsPerHour: 120,
    maxMirrorBytes: 20_971_520,
  },
  names: { 'owner@example.com': 'Owner' },
  credentials: '.local/cloud.env',
  gramboxEnv: '.local/grambox.env',
}
