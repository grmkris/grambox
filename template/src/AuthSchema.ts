/**
 * `@yielded/auth` server schema, Drizzle table definitions, and managed persistence mapping for Grambox:
 * stateful D1 sessions + WebAuthn Passkeys (sign-in, enrollment, listing, renaming, removal).
 */
import { Auth, Passkey, Schema as AuthSchema, Sessions } from '@yielded/auth'
import { AuthPersistence } from '@yielded/auth-persistence-drizzle/D1'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { Effect } from 'effect'
import { AccountClaims, AuthApi, authCsrf } from './AuthContract.ts'

export { AccountClaims, authCsrf }

const authAccounts = sqliteTable('auth_accounts', {
  id: text('id').primaryKey(),
  email: text('email').notNull(),
  name: text('name').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  securityRevision: text('security_revision').notNull(),
})

export const authRequirement = Sessions.AuthenticationRequirement.make({
  alternatives: [{ factors: ['possession'], userVerified: false, phishingResistant: false, minimumCredentials: 1 }],
  maximumAgeMillis: 300_000,
})

export const sessionConfig = Sessions.stateful({ idleTimeout: '30 days', maxAge: '30 days' })

export const AppAuth = Auth.make(AuthApi, {
  sessions: sessionConfig,
  strategies: {
    passkey: Passkey.make({}),
    passkeyMgmt: Passkey.makeManagement({
      management: {
        maximumCredentials: 10,
        maximumEvidenceAgeMillis: 300_000,
        requireImmediateInvalidation: false,
      },
    }),
  },
  defaultStrategy: 'passkey',
})

export const AuthPersist = AuthPersistence.make(AppAuth)

export const authStorage = AuthPersist.managed({
  subjects: {
    table: authAccounts,
    id: 'id',
    status: 'enabled',
    activeValue: true,
    securityRevision: 'securityRevision',
    idCodec: AuthSchema.SubjectId,
    requirements: () => Effect.succeed(authRequirement),
    actionRequirements: () => Effect.succeed(authRequirement),
  },
  prefix: 'grambox_auth',
})

export const sessionCookieName = (secure: boolean): string => (secure ? '__Host-grambox-session' : 'grambox-session')
