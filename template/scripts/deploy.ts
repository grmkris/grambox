/**
 * Builds the Vite 8 Web UI bundle, then plans and deploys Grambox via Alchemy v2 (`alchemy.run.ts`).
 *
 *   bun run deploy          build web, plan, then deploy
 *   bun run deploy --plan   build web and plan only
 */
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { grambox } from '../grambox.config.ts'
import { accountPair } from './cloud.ts'
import { readSecrets } from './secrets.ts'

const app = join(import.meta.dirname, '..')
if (process.env['ALCHEMY_TEST_DEV'] !== undefined) {
  throw new Error('ALCHEMY_TEST_DEV is set: refusing to deploy from a local test shell')
}

const buildRes = spawnSync('bun', ['run', 'build:web'], { cwd: app, stdio: 'inherit' })
if (buildRes.status !== 0) process.exit(buildRes.status ?? 1)

const secrets = readSecrets(grambox.gramboxEnv)
const sessionSecret = secrets.get('GRAMBOX_SESSION_SECRET') ?? ''
const botToken = secrets.get('TELEGRAM_BOT_TOKEN') ?? ''
const webhookSecret = secrets.get('TELEGRAM_WEBHOOK_SECRET') ?? ''

if (sessionSecret.length < 32) {
  throw new Error(`Set GRAMBOX_SESSION_SECRET (32+ chars) in ${grambox.gramboxEnv}`)
}
if (botToken === '') {
  throw new Error(`Set TELEGRAM_BOT_TOKEN in ${grambox.gramboxEnv}`)
}
if (webhookSecret.length < 16) {
  throw new Error(`Set TELEGRAM_WEBHOOK_SECRET (16+ chars, A-Za-z0-9_-) in ${grambox.gramboxEnv}`)
}

const inherited = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(CLOUDFLARE_|GRAMBOX_|TELEGRAM_|ALCHEMY_STAGE)/u.test(name)),
)

const optionalEnv = (key: string): Record<string, string> => {
  const val = secrets.get(key) ?? ''
  return val === '' ? {} : { [key]: val }
}

const env = {
  ...inherited,
  ...accountPair(),
  GRAMBOX_SESSION_SECRET: sessionSecret,
  TELEGRAM_BOT_TOKEN: botToken,
  TELEGRAM_WEBHOOK_SECRET: webhookSecret,
  ...optionalEnv('GRAMBOX_TEAM'),
  ...optionalEnv('TELEGRAM_CHAT_ID'),
  ...optionalEnv('TELEGRAM_ALLOWED_USER_IDS'),
  ALCHEMY_PLAIN: '1',
  ALCHEMY_TELEMETRY_DISABLED: '1',
}

const alchemy = join(dirname(Bun.resolveSync('alchemy/package.json', app)), 'bin', 'alchemy.js')

const run = (action: 'plan' | 'deploy') => {
  const args = [alchemy, action, 'alchemy.run.ts', '--stage', 'prod', '--no-input']
  const result = spawnSync('bun', action === 'deploy' ? [...args, '--yes'] : args, { cwd: app, stdio: 'inherit', env })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run('plan')
if (!process.argv.includes('--plan')) run('deploy')
