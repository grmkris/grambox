/**
 * Scoped static Bearer tokens for cross-app notifications (`POST /api/notify`).
 * Tokens are stored hashed (SHA-256) in D1, scoped to allowed topic slugs, and rotatable in Settings.
 */
import { DateTime, Effect, Option, Schema } from 'effect'
import { randomId, randomToken, sha256Hex } from './Crypto.ts'
import type { Env } from './Env.ts'
import { attempt, mustDecode, refuse } from './Http.ts'
import type { NotifyTokenView } from './Model.ts'

const TokenRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  token_prefix: Schema.String,
  allowed_topics_json: Schema.String,
  created_by: Schema.String,
  last_used_at: Schema.NullOr(Schema.String),
  revoked_at: Schema.NullOr(Schema.String),
  created_at: Schema.String,
})

const decodeTokens = mustDecode(Schema.decodeUnknownOption(Schema.Array(TokenRow)), 'notify_tokens row')
const StringArrayJson = Schema.fromJsonString(Schema.Array(Schema.String))

const parseTopics = (raw: string): ReadonlyArray<string> => {
  const parsed = Schema.decodeUnknownOption(StringArrayJson)(raw)
  return Option.isSome(parsed) && parsed.value.length > 0 ? parsed.value : ['*']
}

const mapToken = (row: typeof TokenRow.Type): NotifyTokenView => ({
  id: row.id,
  name: row.name,
  tokenPrefix: row.token_prefix,
  allowedTopics: parseTopics(row.allowed_topics_json),
  createdBy: row.created_by,
  lastUsedAt: row.last_used_at,
  revokedAt: row.revoked_at,
  createdAt: row.created_at,
})

export const listNotifyTokens = Effect.fn('grambox.notifyTokens.list')(function* (db: D1Database) {
  const res = yield* attempt(() =>
    db
      .prepare(
        `SELECT id, name, token_prefix, allowed_topics_json, created_by, last_used_at, revoked_at, created_at
         FROM notify_tokens
         ORDER BY created_at DESC
         LIMIT 100`,
      )
      .all(),
  )
  return (yield* decodeTokens(res.results)).map(mapToken)
})

export const createNotifyToken = Effect.fn('grambox.notifyTokens.create')(function* (
  db: D1Database,
  input: { readonly name: string; readonly allowedTopics: ReadonlyArray<string>; readonly createdBy: string },
) {
  const cleanName = input.name.trim().slice(0, 80)
  if (cleanName === '') return yield* refuse(400, 'invalid_name')
  const topics = input.allowedTopics.map((t) => t.trim().toLowerCase()).filter((t) => t !== '')
  const allowedTopics = topics.length === 0 || topics.includes('*') ? ['*'] : [...new Set(topics)]
  const id = `ntk_${randomId()}`
  const secret = `gbx_${randomToken(28)}`
  const hash = yield* attempt(() => sha256Hex(secret))
  const prefix = secret.slice(0, 12)
  const nowIso = DateTime.formatIso(yield* DateTime.now)
  yield* attempt(() =>
    db
      .prepare(
        `INSERT INTO notify_tokens (id, name, token_hash, token_prefix, allowed_topics_json, created_by, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      )
      .bind(id, cleanName, hash, prefix, JSON.stringify(allowedTopics), input.createdBy, nowIso)
      .run(),
  )
  return {
    token: secret,
    record: {
      id,
      name: cleanName,
      tokenPrefix: prefix,
      allowedTopics,
      createdBy: input.createdBy,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: nowIso,
    } satisfies NotifyTokenView,
  }
})

export const revokeNotifyToken = Effect.fn('grambox.notifyTokens.revoke')(function* (db: D1Database, id: string) {
  const nowIso = DateTime.formatIso(yield* DateTime.now)
  const res = yield* attempt(() =>
    db.prepare('UPDATE notify_tokens SET revoked_at = ?2 WHERE id = ?1 AND revoked_at IS NULL').bind(id, nowIso).run(),
  )
  if ((res.meta.changes ?? 0) === 0) return yield* refuse(404, 'token_not_found')
  return { ok: true }
})

interface VerifiedNotifyToken {
  readonly id: string
  readonly name: string
  readonly allowedTopics: ReadonlyArray<string>
}

export const verifyNotifyBearer = Effect.fn('grambox.notifyTokens.verify')(function* (request: Request, env: Env) {
  const auth = request.headers.get('authorization') ?? ''
  const token = /^Bearer\s+(\S+)$/iu.exec(auth.trim())?.[1]
  if (token === undefined || token === '') return undefined
  const hash = yield* attempt(() => sha256Hex(token))
  const res = yield* attempt(() =>
    env.DB.prepare(
      `SELECT id, name, token_prefix, allowed_topics_json, created_by, last_used_at, revoked_at, created_at
       FROM notify_tokens
       WHERE token_hash = ?1 AND revoked_at IS NULL LIMIT 1`,
    )
      .bind(hash)
      .all(),
  )
  const row = (yield* decodeTokens(res.results))[0]
  if (row === undefined) return undefined
  const nowIso = DateTime.formatIso(yield* DateTime.now)
  yield* attempt(() =>
    env.DB.prepare('UPDATE notify_tokens SET last_used_at = ?2 WHERE id = ?1').bind(row.id, nowIso).run(),
  ).pipe(Effect.ignore)
  return {
    id: row.id,
    name: row.name,
    allowedTopics: parseTopics(row.allowed_topics_json),
  } satisfies VerifiedNotifyToken
})
