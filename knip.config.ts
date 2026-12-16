import type { KnipConfig } from 'knip'

export default {
  workspaces: {
    '.': {
      entry: ['*.config.ts', 'tools/*.ts'],
      ignoreDependencies: ['@effect/language-service', '@effect/tsgo', 'lefthook'],
    },
    template: {
      entry: ['alchemy.run.ts', 'src/Worker.ts', 'web/src/entry.ts', 'scripts/*.ts', 'test/**/*.test.ts'],
      project: ['*.ts', 'src/**/*.ts', 'web/src/**/*.ts', 'scripts/**/*.ts', 'test/**/*.ts'],
      ignoreDependencies: ['@effect/language-service', 'tailwindcss'],
    },
  },
} satisfies KnipConfig
