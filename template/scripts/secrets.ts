/** Reads a mode-600 KEY=VALUE env file outside Git (`~/` or relative to this template folder). */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

const appDir = join(import.meta.dirname, '..')

export const resolveSecretPath = (rawPath: string): string => {
  if (rawPath.startsWith('~/')) return join(homedir(), rawPath.slice(2))
  return isAbsolute(rawPath) ? rawPath : join(appDir, rawPath)
}

const stripQuotes = (raw: string): string => {
  const doubleQuoted = raw.startsWith('"') && raw.endsWith('"')
  const singleQuoted = raw.startsWith("'") && raw.endsWith("'")
  return doubleQuoted || singleQuoted ? raw.slice(1, -1) : raw
}

const parseEnvLine = (line: string): readonly [string, string] | undefined => {
  const trimmed = line.trim()
  if (trimmed === '' || trimmed.startsWith('#')) return undefined
  const clean = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
  const eq = clean.indexOf('=')
  if (eq === -1) return undefined
  const key = clean.slice(0, eq).trim()
  return key === '' ? undefined : [key, stripQuotes(clean.slice(eq + 1).trim())]
}

export const readSecrets = (rawPath: string): ReadonlyMap<string, string> => {
  const fullPath = resolveSecretPath(rawPath)
  if (!existsSync(fullPath)) throw new Error(`Missing secrets file: ${fullPath}`)
  const mode = statSync(fullPath).mode & 0o777
  if ((mode & 0o077) !== 0) {
    throw new Error(`Refusing ${fullPath}: permissions are ${mode.toString(8)}, expected 600 (chmod 600 ${fullPath})`)
  }
  const out = new Map<string, string>()
  for (const line of readFileSync(fullPath, 'utf8').split(/\r?\n/u)) {
    const entry = parseEnvLine(line)
    if (entry !== undefined) out.set(entry[0], entry[1])
  }
  return out
}
