/**
 * Checker canary verification: proves Rust `oxlint` (`tsrs-lint` + `grambox` anti-slop plugin) and `@effect/tsgo`
 * (`tsrs` + Effect language service) catch real violations instead of silently passing.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { effectTsrsBinary, parseEffectTsrsOutput } from './effect-tsrs.ts'

const root = path.resolve(import.meta.dirname, '..')
const tsrsLint = path.join(root, 'node_modules', '.bin', 'tsrs-lint')
const oxlintBin = path.join(root, 'node_modules', '.bin', 'oxlint')
const cacheBase = path.join(root, 'node_modules', '.cache')
mkdirSync(cacheBase, { recursive: true })
const tempDir = mkdtempSync(path.join(cacheBase, 'grambox-canary-'))

const run = async (cmd: readonly string[], env: NodeJS.ProcessEnv = process.env) => {
  const child = Bun.spawn([...cmd], { cwd: root, env, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { exitCode, output: `${stdout}\n${stderr}` }
}

try {
  const effectFile = path.join(tempDir, 'canary-effect.ts')
  const tsconfig = path.join(tempDir, 'tsconfig.json')
  writeFileSync(
    effectFile,
    `import { Effect } from 'effect'
export const broken = Effect.gen(function* () {
  Effect.succeed(1)
  const bad: number = 'not-a-number'
  return bad
})
`,
  )
  writeFileSync(
    tsconfig,
    JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'Preserve',
        moduleResolution: 'Bundler',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        plugins: [{ name: '@effect/language-service', diagnosticSeverity: { floatingEffect: 'error' } }],
      },
      include: ['canary-effect.ts'],
    }),
  )
  const tsrsRes = await run([effectTsrsBinary(), '--noEmit', '-p', tsconfig])
  const parsed = parseEffectTsrsOutput(tsrsRes.output)
  const hasFloating = parsed.diagnostics.some((d) => d.name === 'floatingEffect')
  const hasTs2322 = parsed.typescriptDiagnostics.some((d) => d.code === 2322)
  if (!hasFloating || !hasTs2322) {
    throw new Error(`effect-tsgo tsrs canary failed (floating=${hasFloating}, ts2322=${hasTs2322}):\n${tsrsRes.output}`)
  }

  const lintFile = path.join(tempDir, 'canary-lint.ts')
  writeFileSync(
    lintFile,
    `import { Effect } from 'effect'
export const badCast = (x: unknown) => (x as string as number)
export const badEffect = Effect.gen(function* () {
  throw new Error('boom')
})
`,
  )
  const lintRes = await run([oxlintBin, '-c', path.join(root, 'oxlint.config.ts'), lintFile], {
    ...process.env,
    OXLINT_TSGOLINT_PATH: tsrsLint,
    TSRS_FAST: '0',
  })
  if (
    lintRes.exitCode === 0 ||
    !lintRes.output.includes('no-chained-type-assertions') ||
    !lintRes.output.includes('no-throw-in-effect-gen')
  ) {
    throw new Error(`oxlint anti-slop canary failed (code=${lintRes.exitCode}):\n${lintRes.output}`)
  }

  console.log('checker-canaries: effect-tsgo (tsrs) + oxlint (tsrs-lint + anti-slop) verified')
} finally {
  rmSync(tempDir, { recursive: true, force: true })
}
