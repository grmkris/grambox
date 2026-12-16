/**
 * Standalone Alchemy v2 stack for Grambox (`<name>-state`), separate from your product stack so Telegram ops
 * never block or ride along with a product release. Deploy with `bun run deploy`.
 */
import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Alchemy from 'alchemy'
import { grambox } from './grambox.config.ts'
import { resources } from './stack.ts'

export default Alchemy.Stack(
  grambox.name,
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state({
      workerName: grambox.stateWorker ?? `${grambox.name}-state`,
      accountId: grambox.account,
    }),
  },
  resources(grambox),
)
