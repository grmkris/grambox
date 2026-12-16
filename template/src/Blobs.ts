/**
 * R2 blob storage adapter for Grambox media (voice notes, photos, videos, documents).
 * Content-addressed under `blobs/<sha256>` with native HTTP Range reads for `<audio>` / `<video>` scrubbing.
 */
import { Effect } from 'effect'
import { sha256Hex } from './Crypto.ts'
import type { Env } from './Env.ts'
import { attempt } from './Http.ts'

export interface BlobRange {
  readonly offset: number
  readonly length: number
}

const blobKey = (sha: string): string => `blobs/${sha}`

export const writeBlob = Effect.fn('grambox.blobs.write')(function* (
  env: Env,
  bytes: Uint8Array,
  contentType?: string,
) {
  const sha = yield* attempt(() => sha256Hex(bytes))
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const existing = yield* attempt(() => env.BLOBS.head(blobKey(sha)))
  if (existing === null) {
    yield* attempt(() =>
      env.BLOBS.put(blobKey(sha), copy, {
        sha256: sha,
        ...(contentType === undefined ? {} : { httpMetadata: { contentType } }),
      }),
    )
  }
  return { sha256: sha, sizeBytes: copy.byteLength }
})

export const readBlobBytes = Effect.fn('grambox.blobs.readBytes')(function* (env: Env, sha: string) {
  const obj = yield* attempt(() => env.BLOBS.get(blobKey(sha)))
  if (obj === null) return undefined
  const buf = yield* attempt(() => obj.arrayBuffer())
  return new Uint8Array(buf)
})

export const readBlobObject = Effect.fn('grambox.blobs.readObject')(function* (
  env: Env,
  sha: string,
  range?: BlobRange,
) {
  const obj = yield* attempt(() =>
    range === undefined ? env.BLOBS.get(blobKey(sha)) : env.BLOBS.get(blobKey(sha), { range }),
  )
  return obj === null ? undefined : obj
})

const parseSuffixRange = (rawEnd: string, totalSize: number) => {
  const suffix = Number.parseInt(rawEnd, 10)
  if (!Number.isFinite(suffix) || suffix <= 0) return undefined
  const start = Math.max(0, totalSize - suffix)
  const end = totalSize - 1
  return { start, end, length: end - start + 1 }
}

const parseExplicitRange = (rawStart: string, rawEnd: string, totalSize: number) => {
  const start = Number.parseInt(rawStart, 10)
  if (!Number.isFinite(start) || start < 0 || start >= totalSize) return undefined
  if (rawEnd === '') return { start, end: totalSize - 1, length: totalSize - start }
  const parsedEnd = Number.parseInt(rawEnd, 10)
  if (!Number.isFinite(parsedEnd) || parsedEnd < start) return undefined
  const end = Math.min(totalSize - 1, parsedEnd)
  return { start, end, length: end - start + 1 }
}

export const parseByteRange = (
  header: string | null,
  totalSize: number,
): { readonly start: number; readonly end: number; readonly length: number } | undefined => {
  if (header === null || totalSize <= 0) return undefined
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(header.trim())
  if (match === null) return undefined
  const rawStart = match[1] ?? ''
  const rawEnd = match[2] ?? ''
  if (rawStart === '' && rawEnd === '') return undefined
  return rawStart === '' ? parseSuffixRange(rawEnd, totalSize) : parseExplicitRange(rawStart, rawEnd, totalSize)
}
