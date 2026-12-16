/** Loads Cloudflare deploy credentials and provides shared D1 REST helpers pinned to `grambox.config.ts`. */
import { Schema } from 'effect'
import { grambox } from '../grambox.config.ts'
import { readSecrets } from './secrets.ts'

const CfListDbSchema = Schema.Struct({
  success: Schema.Boolean,
  result: Schema.Array(Schema.Struct({ uuid: Schema.String, name: Schema.String })),
})

export const accountPair = (): { readonly CLOUDFLARE_API_TOKEN: string; readonly CLOUDFLARE_ACCOUNT_ID: string } => {
  const creds = readSecrets(grambox.credentials)
  const token = creds.get('CLOUDFLARE_API_TOKEN') ?? ''
  const accountId = creds.get('CLOUDFLARE_ACCOUNT_ID') ?? ''
  if (token === '' || accountId === '') {
    throw new Error(`Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in ${grambox.credentials}`)
  }
  if (accountId !== grambox.account) {
    throw new Error(
      `Refusing deploy: ${grambox.credentials} has account ${accountId}, but grambox.config.ts pins ${grambox.account}`,
    )
  }
  return { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId }
}

export const cfD1Query = async (
  accountId: string,
  cfToken: string,
  dbId: string,
  sql: string,
  params: ReadonlyArray<unknown>,
): Promise<void> => {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${dbId}/query`, {
    method: 'POST',
    headers: { authorization: `Bearer ${cfToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sql, params }),
  })
  if (!res.ok) throw new Error(`Cloudflare D1 query failed (${res.status}): ${await res.text()}`)
}

export const findD1Uuid = async (accountId: string, cfToken: string, dbName: string): Promise<string> => {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database?name=${encodeURIComponent(dbName)}`,
    { headers: { authorization: `Bearer ${cfToken}` } },
  )
  const parsed = Schema.decodeUnknownSync(CfListDbSchema)(await res.json())
  const found = parsed.result.find((d) => d.name === dbName)
  if (found === undefined) throw new Error(`D1 database "${dbName}" not found. Run \`bun run deploy\` first.`)
  return found.uuid
}
