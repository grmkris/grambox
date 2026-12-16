/**
 * Grambox Alchemy v2 stack (R2 required by default):
 * - One D1 database (`<name>-db`, retained on teardown)
 * - One R2 bucket (`<name>-blobs`, retained on teardown) for mirrored Telegram voice/photo/video/doc media
 * - Cloudflare Email Sending binding (`SEND_EMAIL`) for `@yielded/auth` 6-digit Email OTP login
 * - One Worker (`src/Worker.ts`) with Vite static `@effect/ui` SPA assets (`web/dist`, `runWorkerFirst: true`)
 */
import * as Cloudflare from '@alchemy.run/cloudflare'
import { retain } from 'alchemy/RemovalPolicy'
import { Config, Effect } from 'effect'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { GramboxConfig } from './grambox.config.ts'

const fromHere = (relative: string): string =>
  path.relative(process.cwd(), fileURLToPath(new URL(relative, import.meta.url)))

const compatibility = { date: '2026-12-03' }

export interface DevOptions {
  /** Tests only: omit static assets when running headless Worker tests without a built web bundle. */
  readonly skipAssets?: boolean
}

const parseTeamEnv = (
  raw: string,
): { readonly emails: ReadonlyArray<string>; readonly names: Record<string, string> } => {
  const emails: string[] = []
  const names: Record<string, string> = {}
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (trimmed === '') continue
    const eq = trimmed.indexOf('=')
    if (eq === -1) {
      emails.push(trimmed.toLowerCase())
    } else {
      const email = trimmed.slice(0, eq).trim().toLowerCase()
      const name = trimmed.slice(eq + 1).trim()
      if (email !== '') {
        emails.push(email)
        if (name !== '') names[email] = name
      }
    }
  }
  return { emails, names }
}

const mergedTeam = (config: GramboxConfig, envRaw: string) => {
  const extra = parseTeamEnv(envRaw)
  const emails = [...new Set([...config.auth.emails.map((e) => e.trim().toLowerCase()), ...extra.emails])]
  const names: Record<string, string> = { ...extra.names }
  for (const [email, name] of Object.entries(config.names)) names[email.trim().toLowerCase()] = name
  return { emails, names }
}

const workerAssetsConfig = (dev: DevOptions) =>
  dev.skipAssets === true
    ? {}
    : {
        assets: {
          directory: fromHere('./web/dist'),
          runWorkerFirst: true,
          notFoundHandling: 'single-page-application' as const,
        },
      }

const workerDomainConfig = (config: GramboxConfig) =>
  config.host === undefined
    ? { workersDev: true }
    : { workersDev: false, domain: { name: config.host.host, zoneName: config.host.zone } }

export const resources = (config: GramboxConfig, dev: DevOptions = {}) =>
  Effect.gen(function* () {
    const team = mergedTeam(config, yield* Config.String('GRAMBOX_TEAM').pipe(Config.withDefault('')))
    const sessionSecret = yield* Config.Redacted('GRAMBOX_SESSION_SECRET')
    const botToken = yield* Config.Redacted('TELEGRAM_BOT_TOKEN')
    const webhookSecret = yield* Config.Redacted('TELEGRAM_WEBHOOK_SECRET')
    const chatIdEnv = yield* Config.String('TELEGRAM_CHAT_ID').pipe(Config.withDefault(config.chatId ?? ''))
    const allowedUsersEnv = yield* Config.String('TELEGRAM_ALLOWED_USER_IDS').pipe(
      Config.withDefault((config.allowedUserIds ?? []).join(',')),
    )

    const database = yield* Cloudflare.D1.Database('Database', {
      name: `${config.name}-db`,
      migrations: fromHere('./migrations'),
    }).pipe(retain())

    const blobs = yield* Cloudflare.R2.Bucket('Blobs', {
      name: `${config.name}-blobs`,
    }).pipe(retain())

    const sendEmail = yield* Cloudflare.Email.SendEmail('SendEmail', {})

    const worker = yield* Cloudflare.Worker('Telegram', {
      name: config.name,
      main: fromHere('./src/Worker.ts'),
      compatibility,
      ...workerAssetsConfig(dev),
      env: {
        DB: database,
        BLOBS: blobs,
        SEND_EMAIL: sendEmail,
        TITLE: config.title,
        TEAM_EMAILS: JSON.stringify(team.emails),
        NAMES: JSON.stringify(team.names),
        SESSION_SECRET: sessionSecret,
        SESSION_DAYS: String(config.auth.sessionDays),
        AUTH_EMAIL_FROM: config.auth.emailFrom,
        TELEGRAM_BOT_TOKEN: botToken,
        TELEGRAM_WEBHOOK_SECRET: webhookSecret,
        PRIMARY_CHAT_ID: chatIdEnv,
        ALLOWED_USER_IDS: allowedUsersEnv,
        SEED_TOPICS_JSON: JSON.stringify(config.topics),
        MAX_POSTS_PER_HOUR: String(config.limits?.maxPostsPerHour ?? 120),
        MAX_MIRROR_BYTES: String(config.limits?.maxMirrorBytes ?? 20_971_520),
      },
      crons: ['19 * * * *'],
      observability: { enabled: true, logs: { enabled: true, invocationLogs: false } },
      ...workerDomainConfig(config),
    })

    return { url: worker.url.as<string>(), workerName: worker.workerName.as<string>() }
  })
