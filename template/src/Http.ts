/** HTTP helpers, security headers, body decoding, and typed error constructors. */
import { Effect, Option } from 'effect'
import { Refused, Unavailable } from './Model.ts'

export const refuse = (status: number, error: string, detail?: string): Effect.Effect<never, Refused> =>
  Effect.fail(new Refused(detail === undefined ? { status, error } : { status, error, detail }))

export const attempt = <A>(run: () => Promise<A>): Effect.Effect<A, Unavailable> =>
  Effect.tryPromise({ try: run, catch: (cause) => new Unavailable({ cause }) })

export const mustDecode =
  <A>(decode: (input: unknown) => Option.Option<A>, what: string) =>
  (input: unknown): Effect.Effect<A, Unavailable> =>
    Option.match(decode(input), {
      onNone: () => Effect.fail(new Unavailable({ cause: `${what} has an unexpected shape` })),
      onSome: (value) => Effect.succeed(value),
    })

export const guardHeaders: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-robots-tag': 'noindex, nofollow',
  'x-frame-options': 'DENY',
}

export const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: { ...guardHeaders, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })

export const problem = (failure: Refused): Response =>
  json(
    failure.detail === undefined ? { error: failure.error } : { error: failure.error, detail: failure.detail },
    failure.status,
  )

export const text = (body: string, status: number, contentType = 'text/plain; charset=utf-8'): Response =>
  new Response(body, {
    status,
    headers: { ...guardHeaders, 'content-type': contentType, 'cache-control': 'no-store' },
  })

export const notFound = (): Response => text('Not found.', 404)

export const escapeHtml = (raw: string): string =>
  raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

export const bodyOf = <A>(
  request: Request,
  decode: (input: unknown) => Option.Option<A>,
  error: string,
): Effect.Effect<A, Refused> =>
  Effect.tryPromise({ try: (): Promise<unknown> => request.json(), catch: () => undefined }).pipe(
    Effect.option,
    Effect.flatMap((body) =>
      Option.match(Option.flatMap(body, decode), {
        onNone: () => refuse(400, error),
        onSome: (value) => Effect.succeed(value),
      }),
    ),
  )

export const privately = (response: Response): Response => {
  const headers = new Headers(response.headers)
  headers.set('cross-origin-resource-policy', 'same-origin')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}
