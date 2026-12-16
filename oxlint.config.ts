import { defineConfig } from 'oxlint'

/**
 * Strict type-aware lint bar backed by Rust `tsrs-lint` (via `tools/oxlint.ts`), so copying `template/` into any
 * strict host monorepo lands completely green.
 */
export default defineConfig({
  ignorePatterns: [
    '**/dist/**',
    '**/.alchemy/**',
    '**/.wrangler/**',
    '**/migrations/**',
    'references/**',
    'tools/oxlint-plugin.ts',
  ],
  options: { typeAware: true, reportUnusedDisableDirectives: 'error' },
  categories: { correctness: 'error', suspicious: 'error' },
  plugins: ['typescript', 'unicorn', 'oxc', 'import', 'promise', 'vitest'],
  jsPlugins: ['oxlint-plugin-complexity', './tools/oxlint-plugin.ts'],
  env: { es2024: true },
  rules: {
    'import/no-cycle': 'error',
    'import/no-unassigned-import': ['error', { allow: ['**/*.css'] }],
    'vitest/no-standalone-expect': ['error', { additionalTestBlockFunctions: ['it.effect', 'it.live', 'it.scoped'] }],
    'typescript/no-explicit-any': 'error',
    'typescript/no-non-null-assertion': 'error',
    'typescript/no-floating-promises': ['error', { ignoreVoid: false }],
    'typescript/no-misused-promises': 'error',
    'typescript/switch-exhaustiveness-check': 'error',
    'typescript/only-throw-error': 'error',
    'typescript/no-unsafe-type-assertion': 'error',
    'typescript/consistent-return': 'off',
    'typescript/no-unsafe-argument': 'error',
    'typescript/no-unsafe-assignment': 'error',
    'typescript/no-unsafe-call': 'error',
    'typescript/no-unsafe-member-access': 'error',
    'typescript/no-unsafe-return': 'error',
    'no-console': 'error',
    'no-empty': 'error',
    'no-unused-vars': [
      'error',
      { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_', ignoreRestSiblings: true },
    ],
    'max-lines': ['error', { max: 500, skipBlankLines: true, skipComments: true }],
    'max-lines-per-function': ['error', { max: 80, skipBlankLines: true, skipComments: true }],
    'max-depth': ['error', 4],
    'complexity/complexity': ['error', { cyclomatic: 20, cognitive: 15 }],
    'grambox/no-chained-type-assertions': 'error',
    'grambox/no-module-mocking': 'error',
    'grambox/no-reflect-escape': 'error',
    'grambox/no-throw-in-effect-gen': 'error',
    'grambox/no-manual-tag-check': 'error',
  },
  overrides: [
    { files: ['template/scripts/**', 'tools/**'], rules: { 'no-console': 'off' } },
    { files: ['**/*.test.ts'], rules: { 'max-lines-per-function': 'off' } },
    {
      files: ['template/test/FakeEnv.ts'],
      rules: {
        'typescript/no-unsafe-type-assertion': 'off',
        'typescript/no-unsafe-class-instance-assignment': 'off',
      },
    },
  ],
})
