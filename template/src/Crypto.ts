/** Web Crypto primitives shared by auth cookies, webhook secrets, bearer token hashes, and R2 digests. */

const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

export const sha256Hex = async (input: string | Uint8Array): Promise<string> => {
  const raw = typeof input === 'string' ? new TextEncoder().encode(input) : input
  const copy = new Uint8Array(raw.byteLength)
  copy.set(raw)
  const digest = await crypto.subtle.digest('SHA-256', copy)
  return toHex(new Uint8Array(digest))
}

export const toBase64 = (bytes: Uint8Array): string => {
  let binary = ''
  for (const byte of bytes) binary += String.fromCodePoint(byte)
  return btoa(binary)
}

export const toBase64Url = (bytes: Uint8Array): string =>
  toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')

export const decodeBase64Bytes = (raw: string): Uint8Array | undefined => {
  try {
    const bin = atob(raw.replaceAll(/\s+/gu, ''))
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return undefined
  }
}

export const randomToken = (byteLength = 24): string => {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return toBase64Url(bytes)
}

export const randomId = (): string => randomToken(16)

export const randomCode6 = (): string => {
  const buf = new Uint32Array(1)
  crypto.getRandomValues(buf)
  return String((buf[0] ?? 0) % 1_000_000).padStart(6, '0')
}

export const deriveKeyBase64Url = async (secret: string, label: string): Promise<string> => {
  const raw = new TextEncoder().encode(`grambox:${label}:${secret}`)
  const copy = new Uint8Array(raw.byteLength)
  copy.set(raw)
  const digest = await crypto.subtle.digest('SHA-256', copy)
  return toBase64Url(new Uint8Array(digest))
}

export const timingSafeEqual = (a: string, b: string): boolean => {
  const enc = new TextEncoder()
  const ab = enc.encode(a)
  const bb = enc.encode(b)
  if (ab.byteLength !== bb.byteLength) return false
  let diff = 0
  for (let i = 0; i < ab.byteLength; i += 1) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0)
  }
  return diff === 0
}

export const readCookie = (request: Request, name: string): string | undefined => {
  const header = request.headers.get('cookie')
  if (header === null) return undefined
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim()
  }
  return undefined
}
