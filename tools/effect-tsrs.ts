import { Schema } from 'effect'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { parseSync } from 'oxc-parser'

export const UNUSED_DIRECTIVE = 377_000

const PackageVersion = Schema.Struct({ version: Schema.String })
const decodePackageVersion = Schema.decodeUnknownSync(PackageVersion)

const UpstreamManifest = Schema.Struct({
  components: Schema.Struct({
    tsrs: Schema.Record(Schema.String, Schema.Unknown),
  }),
})
const decodeUpstreamManifest = Schema.decodeUnknownSync(UpstreamManifest)

const root = path.resolve(import.meta.dirname, '..')
const rootRequire = () => createRequire(path.join(root, 'package.json'))

const installedTsrsVersion = (): string => {
  const pkgPath = rootRequire().resolve('tsrs/package.json')
  return decodePackageVersion(JSON.parse(readFileSync(pkgPath, 'utf8'))).version
}

const effectTsgoPlatformDir = (): string => {
  const tsgoPkg = rootRequire().resolve('@effect/tsgo/package.json')
  const fromTsgo = createRequire(tsgoPkg)
  return path.dirname(fromTsgo.resolve(`@effect/tsgo-${process.platform}-${process.arch}/package.json`))
}

const supportedTsrsVersions = (): readonly string[] => {
  const manifestPath = path.join(effectTsgoPlatformDir(), 'lib', 'upstream.json')
  return Object.keys(decodeUpstreamManifest(JSON.parse(readFileSync(manifestPath, 'utf8'))).components.tsrs)
}

export const effectTsrsBinary = (): string => {
  const version = installedTsrsVersion()
  const supported = supportedTsrsVersions()
  if (!supported.includes(version)) {
    throw new Error(
      `Installed tsrs ${version} is not shipped by @effect/tsgo (ships: ${supported.join(', ')}); refusing silent fallback.`,
    )
  }
  const binaryName = process.platform === 'win32' ? 'tsrs.exe' : 'tsrs'
  const binary = path.join(effectTsgoPlatformDir(), 'artifacts', 'tsrs', version, binaryName)
  if (!existsSync(binary)) throw new Error(`Missing packaged @effect/tsgo tsrs binary: ${binary}`)
  return binary
}

export interface ParsedDiagnostic {
  readonly severity: string
  readonly message: string
  readonly code: number
  readonly name?: string | undefined
  readonly file?: string | undefined
  readonly line?: number | undefined
  readonly column?: number | undefined
}

export interface ParsedEffectTsrsOutput {
  readonly diagnostics: readonly ParsedDiagnostic[]
  readonly typescriptDiagnostics: readonly ParsedDiagnostic[]
}

interface MutableDiagnostic {
  readonly severity: string
  message: string
  readonly code: number
  readonly name?: string | undefined
  readonly file?: string | undefined
  readonly line?: number | undefined
  readonly column?: number | undefined
}

const LOCATED = /^(.+)\((\d+),(\d+)\): (error|warning|message|suggestion) TS(\d+): (.*)$/u
const GLOBAL = /^(error|warning|message|suggestion) TS(\d+): (.*)$/u
const EFFECT_NAME = /\s+effect\(([^)]+)\)$/u
const isEffectCode = (code: number): boolean => code >= 377_000 && code < 378_000

const parseLocatedLine = (
  rawLine: string,
  diagnostics: MutableDiagnostic[],
  typescriptDiagnostics: MutableDiagnostic[],
): MutableDiagnostic | undefined => {
  const match = LOCATED.exec(rawLine)
  if (match === null) return undefined
  const [, rawFile, rawLineNo, rawColNo, severity, rawCode, rawMessage] = match
  if (
    rawFile === undefined ||
    rawLineNo === undefined ||
    rawColNo === undefined ||
    severity === undefined ||
    rawCode === undefined ||
    rawMessage === undefined
  ) {
    return undefined
  }
  const code = Number(rawCode)
  const file = path.resolve(root, rawFile)
  const line = Number(rawLineNo)
  const column = Number(rawColNo)
  if (isEffectCode(code)) {
    const suffix = EFFECT_NAME.exec(rawMessage)
    const name = code === UNUSED_DIRECTIVE ? 'unusedDirective' : (suffix?.[1] ?? `TS${code}`)
    const message = suffix === null ? rawMessage : rawMessage.slice(0, suffix.index)
    const entry: MutableDiagnostic = { severity, message, code, name, file, line, column }
    diagnostics.push(entry)
    return entry
  }
  const entry: MutableDiagnostic = { severity, message: rawMessage, code, file, line, column }
  typescriptDiagnostics.push(entry)
  return entry
}

const parseGlobalLine = (
  rawLine: string,
  typescriptDiagnostics: MutableDiagnostic[],
): MutableDiagnostic | undefined => {
  const match = GLOBAL.exec(rawLine)
  if (match === null) return undefined
  const [, severity, rawCode, rawMessage] = match
  if (severity === undefined || rawCode === undefined || rawMessage === undefined) return undefined
  const entry: MutableDiagnostic = { severity, message: rawMessage, code: Number(rawCode) }
  typescriptDiagnostics.push(entry)
  return entry
}

export const parseEffectTsrsOutput = (stdout: string): ParsedEffectTsrsOutput => {
  const diagnostics: MutableDiagnostic[] = []
  const typescriptDiagnostics: MutableDiagnostic[] = []
  let last: MutableDiagnostic | undefined

  for (const rawLine of stdout.split(/\r?\n/u)) {
    if (rawLine === '') continue
    const next =
      parseLocatedLine(rawLine, diagnostics, typescriptDiagnostics) ?? parseGlobalLine(rawLine, typescriptDiagnostics)
    if (next !== undefined) {
      last = next
    } else if (/^\s/u.test(rawLine) && last !== undefined) {
      last.message = `${last.message}\n${rawLine}`
    }
  }
  return { diagnostics, typescriptDiagnostics }
}

export const filterRealUnusedDirectives = (
  diagnostics: readonly ParsedDiagnostic[],
  readSource: (file: string) => string = (file) => readFileSync(file, 'utf8'),
): readonly ParsedDiagnostic[] => {
  const cache = new Map<string, { source: string; comments: readonly { start: number; end: number }[] }>()
  return diagnostics.filter((item) => {
    if (
      item.code !== UNUSED_DIRECTIVE ||
      item.file === undefined ||
      item.line === undefined ||
      item.column === undefined
    ) {
      return true
    }
    let parsed = cache.get(item.file)
    if (parsed === undefined) {
      const source = readSource(item.file)
      const result = parseSync(item.file, source)
      parsed = { source, comments: result.comments }
      cache.set(item.file, parsed)
    }
    const lines = parsed.source.split('\n')
    const offset = lines.slice(0, item.line - 1).reduce((sum, line) => sum + line.length + 1, 0) + item.column - 1
    return parsed.comments.some((comment) => comment.start <= offset && offset < comment.end)
  })
}
