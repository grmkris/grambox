/** Parsing and normalization helpers for Worker environment configuration. */
import { Option, Schema } from 'effect'
import type { Env } from './Env.ts'

const StringArrayJson = Schema.fromJsonString(Schema.Array(Schema.String))
const StringMapJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String))

export const normalizeAddress = (raw: string): string | undefined => {
  const cleaned = raw.trim().toLowerCase()
  if (cleaned === '' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(cleaned)) return undefined
  return cleaned
}

export const slugifyTopic = (raw: string): string => {
  const slug = raw
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replaceAll(/[\u0300-\u036f]/gu, '')
    .replaceAll(/[^a-z0-9]+/gu, '-')
    .replaceAll(/^-+|-+$/gu, '')
    .slice(0, 48)
  return slug === '' ? 'topic' : slug
}

export const teamEmailsOf = (env: Env): ReadonlyArray<string> => {
  const parsed = Schema.decodeUnknownOption(StringArrayJson)(env.TEAM_EMAILS)
  if (Option.isNone(parsed)) return []
  return [...new Set(parsed.value.map((e) => e.trim().toLowerCase()).filter((e) => e !== ''))]
}

export const displayNameFor = (env: Env, email: string): string => {
  const lower = email.trim().toLowerCase()
  const parsed = Schema.decodeUnknownOption(StringMapJson)(env.NAMES)
  if (Option.isSome(parsed)) {
    const found = parsed.value[lower]
    if (found !== undefined && found.trim() !== '') return found.trim()
  }
  return lower.split('@')[0] ?? lower
}

export const sessionDaysOf = (env: Env): number => {
  const n = Number.parseInt(env.SESSION_DAYS, 10)
  return Number.isFinite(n) && n >= 1 && n <= 365 ? n : 30
}

export const allowedUserIdsOf = (env: Env): ReadonlySet<string> => {
  const out = new Set<string>()
  for (const part of env.ALLOWED_USER_IDS.split(',')) {
    const trimmed = part.trim()
    if (trimmed !== '') out.add(trimmed)
  }
  return out
}

export const maxPostsPerHourOf = (env: Env): number => {
  const n = Number.parseInt(env.MAX_POSTS_PER_HOUR, 10)
  return Number.isFinite(n) && n >= 1 ? n : 120
}

export const maxMirrorBytesOf = (env: Env): number => {
  const n = Number.parseInt(env.MAX_MIRROR_BYTES, 10)
  return Number.isFinite(n) && n >= 1024 ? Math.min(n, 20_971_520) : 20_971_520
}
