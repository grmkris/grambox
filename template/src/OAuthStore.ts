/**
 * D1 persistence for `@yielded/auth`'s OAuth 2.1 Authorization Server:
 * grants (`oauth_grants`), DCR clients (`oauth_clients`), assertion replay receipts (`oauth_assertions`),
 * and per-grant scope + topic policies (`oauth_grant_policies`).
 */
import { OAuthServer } from '@yielded/auth'
import { DateTime, Effect, Option, Schema } from 'effect'
import { attempt, mustDecode } from './Http.ts'
import { type McpScope, McpScopeSchema, type OAuthGrantView } from './Model.ts'

const unavailable = () => new OAuthServer.Unavailable()

const RecordJson = Schema.fromJsonString(OAuthServer.Record)
const StringArrayJson = Schema.fromJsonString(Schema.Array(Schema.String))
const ScopeArrayJson = Schema.fromJsonString(Schema.Array(McpScopeSchema))

const GrantRow = Schema.Struct({ record: Schema.String })
const IdRow = Schema.Struct({ id: Schema.String })
const ClientRow = Schema.Struct({
  client_id: Schema.String,
  name: Schema.String,
  redirect_uris_json: Schema.String,
  application_type: Schema.Literals(['web', 'native']),
})
const PolicyRow = Schema.Struct({
  grant_id: Schema.String,
  scopes_json: Schema.String,
  allowed_topics_json: Schema.String,
  client_name: Schema.String,
})
const FullGrantRow = Schema.Struct({
  id: Schema.String,
  record: Schema.String,
  subject_id: Schema.NullOr(Schema.String),
  client_id: Schema.String,
  client_name: Schema.String,
  expires_at: Schema.Int,
  created_at: Schema.String,
})

const decodeGrants = mustDecode(Schema.decodeUnknownOption(Schema.Array(FullGrantRow)), 'oauth_grants row')
const decodePolicy = mustDecode(Schema.decodeUnknownOption(Schema.Array(PolicyRow)), 'oauth_grant_policies row')
const decodeIdRows = mustDecode(Schema.decodeUnknownOption(Schema.Array(IdRow)), 'oauth_grants id row')

const d1Op = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: unavailable })

export const oauthPersistence = (db: D1Database, onReadGrant?: (grantId: string) => void) =>
  OAuthServer.Persistence.of({
    get: (namespace, id) => {
      onReadGrant?.(id)
      return d1Op(() =>
        db
          .prepare('SELECT record FROM oauth_grants WHERE namespace = ?1 AND id = ?2 LIMIT 1')
          .bind(namespace, id)
          .first(),
      ).pipe(
        Effect.flatMap((row) => {
          if (row === null) return Effect.succeed(undefined)
          const parsed = Schema.decodeUnknownOption(GrantRow)(row)
          if (Option.isNone(parsed)) return Effect.fail(unavailable())
          return Schema.decodeUnknownEffect(RecordJson)(parsed.value.record).pipe(Effect.mapError(unavailable))
        }),
      )
    },
    insert: (namespace, id, record) =>
      Effect.gen(function* () {
        const encoded = yield* Schema.encodeEffect(RecordJson)(record).pipe(Effect.mapError(unavailable))
        const nowIso = DateTime.formatIso(yield* DateTime.now)
        const res = yield* d1Op(() =>
          db
            .prepare(
              `INSERT OR IGNORE INTO oauth_grants (namespace, id, version, record, subject_id, client_id, client_name, expires_at, created_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, '', ?7, ?8)`,
            )
            .bind(
              namespace,
              id,
              record.version,
              encoded,
              record.subjectId ?? null,
              record.authorization.clientId,
              record.expiresAtMillis,
              nowIso,
            )
            .run(),
        )
        return (res.meta.changes ?? 0) === 1
      }),
    compareAndSet: (namespace, id, version, record) =>
      Effect.flatMap(Schema.encodeEffect(RecordJson)(record).pipe(Effect.mapError(unavailable)), (encoded) =>
        d1Op(() =>
          db
            .prepare(
              `UPDATE oauth_grants
               SET version = ?4, record = ?5, subject_id = ?6, expires_at = ?7
               WHERE namespace = ?1 AND id = ?2 AND version = ?3
                 AND json_extract(record, '$.status') != 'Revoked'`,
            )
            .bind(namespace, id, version, record.version, encoded, record.subjectId ?? null, record.expiresAtMillis)
            .run(),
        ),
      ).pipe(Effect.map((res) => (res.meta.changes ?? 0) === 1)),
    revoke: (namespace, id) =>
      d1Op(() =>
        db
          .prepare(
            `UPDATE oauth_grants
             SET record = json_set(record, '$.status', 'Revoked')
             WHERE namespace = ?1 AND id = ?2`,
          )
          .bind(namespace, id)
          .run(),
      ).pipe(Effect.asVoid),
    consumeAssertion: (namespace, receipt) =>
      d1Op(() =>
        db
          .prepare('INSERT OR IGNORE INTO oauth_assertions (namespace, receipt, expires_at) VALUES (?1, ?2, ?3)')
          .bind(namespace, receipt.id, receipt.expiresAtMillis)
          .run(),
      ).pipe(Effect.map((res) => (res.meta.changes ?? 0) === 1)),
  })

export const registeredOAuthClients = (db: D1Database) => ({
  get: (clientId: string) =>
    !/^dcr_[0-9a-f]{32}$/u.test(clientId)
      ? Effect.succeed(undefined)
      : d1Op(() =>
          db
            .prepare(
              'SELECT client_id, name, redirect_uris_json, application_type FROM oauth_clients WHERE client_id = ?1',
            )
            .bind(clientId)
            .first(),
        ).pipe(
          Effect.flatMap((raw) => {
            if (raw === null) return Effect.succeed(undefined)
            const row = Schema.decodeUnknownOption(ClientRow)(raw)
            if (Option.isNone(row)) return Effect.fail(unavailable())
            const uris = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.NonEmptyArray(Schema.String)))(
              row.value.redirect_uris_json,
            )
            if (Option.isNone(uris)) return Effect.fail(unavailable())
            return Effect.succeed({
              clientId: row.value.client_id,
              name: row.value.name,
              redirectUris: uris.value,
              applicationType: row.value.application_type,
              grantTypes: ['authorization_code' as const, 'refresh_token' as const],
            })
          }),
        ),
})

export const storeRegisteredClient = Effect.fn('grambox.oauth.storeClient')(function* (
  db: D1Database,
  client: {
    readonly clientId: string
    readonly name: string
    readonly redirectUris: ReadonlyArray<string>
    readonly applicationType: 'web' | 'native'
  },
) {
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now)
  yield* attempt(() =>
    db
      .prepare(
        `INSERT INTO oauth_clients (client_id, name, redirect_uris_json, application_type, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)`,
      )
      .bind(client.clientId, client.name, JSON.stringify(client.redirectUris), client.applicationType, nowMs)
      .run(),
  )
})

export const findConsentGrantIdByVersion = Effect.fn('grambox.oauth.findConsentGrant')(function* (
  db: D1Database,
  version: string,
) {
  const res = yield* attempt(() =>
    db
      .prepare(
        "SELECT id FROM oauth_grants WHERE version = ?1 AND json_extract(record, '$.status') = 'Consent' LIMIT 1",
      )
      .bind(version)
      .all(),
  )
  return (yield* decodeIdRows(res.results))[0]?.id
})

export const saveGrantPolicy = Effect.fn('grambox.oauth.savePolicy')(function* (
  db: D1Database,
  input: {
    readonly grantId: string
    readonly scopes: ReadonlyArray<McpScope>
    readonly allowedTopics: ReadonlyArray<string>
    readonly clientName: string
  },
) {
  const nowIso = DateTime.formatIso(yield* DateTime.now)
  yield* attempt(() =>
    db.batch([
      db
        .prepare(
          `INSERT INTO oauth_grant_policies (grant_id, scopes_json, allowed_topics_json, client_name, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(grant_id) DO UPDATE SET
             scopes_json = excluded.scopes_json,
             allowed_topics_json = excluded.allowed_topics_json,
             client_name = excluded.client_name,
             updated_at = excluded.updated_at`,
        )
        .bind(
          input.grantId,
          JSON.stringify(input.scopes),
          JSON.stringify(input.allowedTopics),
          input.clientName,
          nowIso,
        ),
      db.prepare('UPDATE oauth_grants SET client_name = ?2 WHERE id = ?1').bind(input.grantId, input.clientName),
    ]),
  )
})

export const loadGrantPolicy = Effect.fn('grambox.oauth.loadPolicy')(function* (db: D1Database, grantId: string) {
  const res = yield* attempt(() =>
    db
      .prepare(
        'SELECT grant_id, scopes_json, allowed_topics_json, client_name FROM oauth_grant_policies WHERE grant_id = ?1',
      )
      .bind(grantId)
      .all(),
  )
  const row = (yield* decodePolicy(res.results))[0]
  if (row === undefined) return undefined
  const scopes = Schema.decodeUnknownOption(ScopeArrayJson)(row.scopes_json)
  const allowedTopics = Schema.decodeUnknownOption(StringArrayJson)(row.allowed_topics_json)
  return {
    scopes: Option.isSome(scopes) ? scopes.value : (['tg:read'] as const),
    allowedTopics: Option.isSome(allowedTopics) ? allowedTopics.value : (['*'] as const),
    clientName: row.client_name,
  }
})

export const listOAuthGrants = Effect.fn('grambox.oauth.listGrants')(function* (db: D1Database) {
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now)
  const res = yield* attempt(() =>
    db
      .prepare(
        `SELECT g.id, g.record, g.subject_id, g.client_id,
                COALESCE(NULLIF(g.client_name, ''), c.name, g.client_id) AS client_name,
                g.expires_at, g.created_at
         FROM oauth_grants g
         LEFT JOIN oauth_clients c ON c.client_id = g.client_id
         WHERE json_extract(g.record, '$.status') = 'Active' AND g.expires_at > ?1
         ORDER BY g.created_at DESC
         LIMIT 100`,
      )
      .bind(nowMs)
      .all(),
  )
  const rows = yield* decodeGrants(res.results)
  const out: OAuthGrantView[] = []
  for (const row of rows) {
    const rec = Schema.decodeUnknownOption(RecordJson)(row.record)
    if (Option.isNone(rec)) continue
    const rawTopics = rec.value.claims?.['allowedTopics']
    const topics = Schema.decodeUnknownOption(Schema.Array(Schema.String))(rawTopics)
    const policy = yield* loadGrantPolicy(db, row.id)
    out.push({
      grantId: row.id,
      clientId: row.client_id || rec.value.authorization.clientId,
      clientName: row.client_name || policy?.clientName || rec.value.authorization.clientId,
      subjectEmail: row.subject_id ?? rec.value.subjectId ?? '',
      status: rec.value.status,
      scopes: [...rec.value.authorization.scopes],
      allowedTopics: Option.isSome(topics) ? [...topics.value] : ['*'],
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(row.expires_at)),
      createdAt: row.created_at,
    })
  }
  return out
})
