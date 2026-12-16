/** Browser WebAuthn Passkey client backed by `@yielded/auth/Client` + `@yielded/auth-simplewebauthn/Browser`. */
import { Client } from '@yielded/auth'
import * as SimpleWebAuthnBrowser from '@yielded/auth-simplewebauthn/Browser'
import { DateTime, Effect, Layer, Redacted } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { AuthApi, authCsrf } from '../../src/AuthContract.ts'
import { randomId } from '../../src/Crypto.ts'
import type { PasskeyView } from '../../src/Model.ts'

const makeAuthClient = () =>
  Client.make(AuthApi, {
    baseUrl: typeof window === 'undefined' ? 'http://localhost' : window.location.origin,
    csrf: authCsrf,
  })

const runClient = <A, E>(
  use: (auth: ReturnType<typeof makeAuthClient>['Service']['auth']) => Effect.Effect<A, E>,
): Promise<A> => {
  const clientTag = makeAuthClient()
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* clientTag
        return yield* use(client.auth)
      }).pipe(Effect.provide(clientTag.layer.pipe(Layer.provide(FetchHttpClient.layer)))),
    ),
  )
}

export const signInWithPasskey = (): Promise<void> =>
  runClient((auth) =>
    Effect.gen(function* () {
      const browser = yield* SimpleWebAuthnBrowser.make()
      const started = yield* auth.passkeyBegin({
        flowId: randomId(),
        commandId: randomId(),
        profileId: 'default',
      })
      const result = yield* browser.authenticate({ started, mediation: 'required' })
      yield* auth.passkeyComplete({
        flowId: result.flowId,
        response: Redacted.value(result.response),
      })
    }),
  )

export const enrollPasskey = (label: string): Promise<void> =>
  runClient((auth) =>
    Effect.gen(function* () {
      const browser = yield* SimpleWebAuthnBrowser.make()
      const started = yield* auth.passkeyEnrollBegin({
        flowId: randomId(),
        commandId: randomId(),
        profileId: 'default',
        name: label.trim() || 'Passkey',
      })
      const result = yield* browser.register(started)
      yield* auth.passkeyEnrollComplete({
        flowId: result.flowId,
        response: Redacted.value(result.response),
      })
    }),
  )

export const listPasskeys = (): Promise<PasskeyView[]> =>
  runClient((auth) =>
    auth.passkeyList({ limit: 50 }).pipe(
      Effect.map((res) =>
        res.credentials.map((item): PasskeyView => ({
          credentialId: item.credentialId,
          name: item.name,
          createdAt: DateTime.formatIso(DateTime.makeUnsafe(item.createdAtMillis)),
          lastUsedAt:
            item.lastUsedAtMillis === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(item.lastUsedAtMillis)),
        })),
      ),
    ),
  )

export const removePasskey = (credentialId: string): Promise<void> =>
  runClient((auth) => auth.passkeyRemove({ commandId: randomId(), credentialId }).pipe(Effect.asVoid))
