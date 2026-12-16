/**
 * Parses Gmail-style search queries for Grambox FTS5 message search:
 * supports `topic:`, `from:`, `status:`, `has:media`, `before:`, `after:`, and free-text terms.
 */

export interface ParsedSearchQuery {
  readonly topic: string | undefined
  readonly from: string | undefined
  readonly status: 'open' | 'addressed' | undefined
  readonly hasMedia: boolean
  readonly before: string | undefined
  readonly after: string | undefined
  readonly ftsQuery: string | undefined
}

interface MutableQuery {
  topic: string | undefined
  from: string | undefined
  status: 'open' | 'addressed' | undefined
  hasMedia: boolean
  before: string | undefined
  after: string | undefined
}

const MEDIA_HAS_VALUES = new Set(['media', 'attachment', 'voice', 'file'])

const tokenize = (raw: string): ReadonlyArray<string> => {
  const tokens: string[] = []
  const re = /"([^"]+)"|(\S+)/gu
  for (const match of raw.matchAll(re)) {
    const quoted = match[1]
    const plain = match[2]
    if (quoted !== undefined && quoted.trim() !== '') tokens.push(`"${quoted.trim()}"`)
    else if (plain !== undefined && plain.trim() !== '') tokens.push(plain.trim())
  }
  return tokens
}

const escapeFtsToken = (raw: string): string | undefined => {
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    const inner = raw.slice(1, -1).replaceAll('"', '""').trim()
    return inner === '' ? undefined : `"${inner}"`
  }
  const cleaned = raw.replaceAll(/["'^*:()[\]{}]/gu, ' ').trim()
  if (cleaned === '') return undefined
  return cleaned
    .split(/\s+/u)
    .filter((p) => p !== '')
    .map((p) => `"${p}"*`)
    .join(' AND ')
}

const applyOperator = (state: MutableQuery, token: string): boolean => {
  if (token.startsWith('"')) return false
  const colon = token.indexOf(':')
  if (colon <= 0) return false
  const key = token.slice(0, colon).toLowerCase()
  const val = token.slice(colon + 1).trim()
  if (val === '') return false
  switch (key) {
    case 'topic':
      state.topic = val.toLowerCase()
      return true
    case 'from':
      state.from = val.toLowerCase()
      return true
    case 'status':
      if (val !== 'open' && val !== 'addressed') return false
      state.status = val
      return true
    case 'has':
      if (!MEDIA_HAS_VALUES.has(val.toLowerCase())) return false
      state.hasMedia = true
      return true
    case 'before':
      state.before = val
      return true
    case 'after':
      state.after = val
      return true
    default:
      return false
  }
}

export const parseSearchQuery = (raw: string): ParsedSearchQuery => {
  const state: MutableQuery = {
    topic: undefined,
    from: undefined,
    status: undefined,
    hasMedia: false,
    before: undefined,
    after: undefined,
  }
  const freeTerms: string[] = []
  for (const token of tokenize(raw)) {
    if (applyOperator(state, token)) continue
    const escaped = escapeFtsToken(token)
    if (escaped !== undefined) freeTerms.push(escaped)
  }
  return {
    ...state,
    ftsQuery: freeTerms.length === 0 ? undefined : freeTerms.join(' AND '),
  }
}
