/**
 * Typecheck with Rust `tsrs` via `@effect/tsgo`: checks both TypeScript and Effect language-service diagnostics
 * across the root tooling project and `template/tsconfig.json`.
 */
import { Schema } from 'effect'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { effectTsrsBinary, filterRealUnusedDirectives, parseEffectTsrsOutput, UNUSED_DIRECTIVE } from './effect-tsrs.ts'

const Config = Schema.Struct({
  compilerOptions: Schema.Struct({ plugins: Schema.Array(Schema.Struct({ name: Schema.String })) }),
})
const decodeConfig = Schema.decodeUnknownSync(Schema.fromJsonString(Config))
const root = path.resolve(import.meta.dirname, '..')
const binary = effectTsrsBinary()

const checkProject = async (project: string): Promise<number> => {
  const tsconfigPath = path.join(root, project)
  const config = decodeConfig(await readFile(tsconfigPath, 'utf8'))
  if (!config.compilerOptions.plugins.some((plugin) => plugin.name === '@effect/language-service')) {
    throw new Error(`Effect diagnostics must be enabled in ${project}`)
  }
  const child = Bun.spawn([binary, '--noEmit', '-p', tsconfigPath], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if ((code !== 0 && code !== 1 && code !== 2) || stderr.trim() !== '') {
    throw new Error(`effect-tsgo tsrs did not complete for ${project} (${code}): ${stderr}`)
  }
  const output = parseEffectTsrsOutput(stdout)
  const effectDiagnostics = filterRealUnusedDirectives(output.diagnostics)
  const findings = [
    ...output.typescriptDiagnostics.filter((item) => item.severity === 'error'),
    ...effectDiagnostics.filter(
      (item) => item.severity === 'error' || item.severity === 'warning' || item.code === UNUSED_DIRECTIVE,
    ),
  ]
  for (const finding of findings) {
    const file = finding.file === undefined ? project : path.relative(root, finding.file)
    console.error(`${file}:${finding.line ?? 0} ${finding.name ?? finding.code}: ${finding.message}`)
  }
  console.log(`effect-tsgo tsrs ${project}: ${findings.length} findings`)
  return findings.length
}

let failures = 0
for (const project of ['tsconfig.json', 'template/tsconfig.json']) failures += await checkProject(project)
process.exit(failures === 0 ? 0 : 1)
