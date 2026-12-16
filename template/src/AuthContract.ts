/**
 * Browser-safe `@yielded/auth` contract shared between the Worker (`AuthSchema.ts`)
 * and the Web SPA (`web/src/PasskeyClient.ts`) without pulling server Drizzle/D1 code into Vite.
 */
import { AuthContract, PasskeyContract } from '@yielded/auth'
import { Schema } from 'effect'

export const AccountClaims = Schema.Struct({
  email: Schema.String,
  name: Schema.String,
})
export type AccountClaims = typeof AccountClaims.Type

const pkMgmt = PasskeyContract.makeManagement('grambox/Auth')

export const AuthApi = AuthContract.make('grambox/Auth', {
  claims: AccountClaims,
  basePath: '/api/auth',
  actions: (sessions) => {
    const pk = PasskeyContract.make('grambox/Auth', sessions)
    return {
      passkeyBegin: AuthContract.fromOperation(pk.operations.Begin, { strategy: 'passkey', method: 'signIn' }),
      passkeyComplete: AuthContract.fromOperation(pk.operations.Complete, {
        strategy: 'passkey',
        method: 'completeSignIn',
        requestFields: { bindingCredential: 'request-binding' },
      }),
      passkeyEnrollBegin: AuthContract.fromOperation(pkMgmt.operations.Begin, {
        strategy: 'passkeyMgmt',
        method: 'enrollPasskey',
      }),
      passkeyEnrollComplete: AuthContract.fromOperation(pkMgmt.operations.Complete, {
        strategy: 'passkeyMgmt',
        method: 'completePasskeyEnrollment',
        requestFields: { bindingCredential: 'request-binding' },
      }),
      passkeyList: AuthContract.fromOperation(pkMgmt.operations.List, {
        strategy: 'passkeyMgmt',
        method: 'listPasskeys',
        mode: 'query',
      }),
      passkeyRename: AuthContract.fromOperation(pkMgmt.operations.Rename, {
        strategy: 'passkeyMgmt',
        method: 'renamePasskey',
      }),
      passkeyRemove: AuthContract.fromOperation(pkMgmt.operations.Remove, {
        strategy: 'passkeyMgmt',
        method: 'removePasskey',
      }),
    }
  },
})

export const authCsrf = { header: 'x-grambox-csrf', value: '1' } as const
