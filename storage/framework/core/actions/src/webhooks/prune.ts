import process from 'node:process'
import { log } from '@stacksjs/logging'
import { pruneWebhookDeliveries } from '@stacksjs/notifications/webhooks'

// `buddy webhooks:prune` and the scheduler's daily run (stacksjs/stacks#3573):
// delete finished webhook delivery attempts older than the retention window,
// `--days <n>` or `notification.webhooks.retentionDays` (default 30).
const args = process.argv.slice(2)
const flag = args.findIndex(arg => arg === '--days' || arg.startsWith('--days='))
const raw = flag === -1 ? undefined : args[flag]!.includes('=') ? args[flag]!.slice('--days='.length) : args[flag + 1]
const days = raw === undefined ? undefined : Number(raw)

if (days !== undefined && (!Number.isFinite(days) || days < 0)) {
  await log.error(`--days takes zero or more days; got ${raw}.`)
  process.exit(1)
}

try {
  const removed = await pruneWebhookDeliveries(days)
  log.success(`Removed ${removed} finished webhook delivery attempt${removed === 1 ? '' : 's'}`)
}
catch (error) {
  log.error(`Could not prune webhook deliveries: ${error instanceof Error ? error.message : String(error)}`)
  await log.flush()
  process.exit(1)
}

await log.flush()
process.exit(0)
