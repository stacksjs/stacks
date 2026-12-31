import process from 'node:process'
import { config, overridesReady } from '@stacksjs/config'
import { pruneAuditChains } from '@stacksjs/database'
import { log } from '@stacksjs/logging'
import { resolveAuditRetentionDays } from '@stacksjs/logging/retention'

// `buddy audit-log:prune` and the scheduler's daily run (stacksjs/stacks#3611):
// delete audit rows older than the retention window, `--days <n>` or
// `logging.auditRetentionDays`, which the compliance profile fills in when it
// is unset. Rows go oldest first, and never past one that does not verify.
const args = process.argv.slice(2)
const flag = args.findIndex(arg => arg === '--days' || arg.startsWith('--days='))
const raw = flag === -1 ? undefined : args[flag]!.includes('=') ? args[flag]!.slice('--days='.length) : args[flag + 1]

if (raw !== undefined && !/^\d+$/.test(raw.trim())) {
  await log.error(`--days takes a whole number of days, or 0 to keep every row; got ${raw}.`)
  process.exit(1)
}

await overridesReady.catch(() => {})
const days = raw !== undefined
  ? Number(raw.trim())
  : await resolveAuditRetentionDays({ env: process.env.AUDIT_RETENTION_DAYS, cfg: (config.logging as { auditRetentionDays?: unknown } | undefined)?.auditRetentionDays })

if (days === 0) {
  log.info('Audit rows are kept forever: no retention is set.')
  await log.flush()
  process.exit(0)
}

try {
  const results = await pruneAuditChains({ retentionDays: days })
  const removed = results.reduce((sum, result) => sum + result.pruned, 0)
  for (const result of results.filter(entry => entry.pruned > 0))
    log.success(`Removed ${result.pruned} ${result.chain} row${result.pruned === 1 ? '' : 's'} older than ${days} days`)
  if (removed === 0)
    log.info(`No audit rows are older than ${days} days.`)

  const stopped = results.filter(result => result.stopped)
  for (const result of stopped)
    log.error(`${result.stopped!.message} Rows from ${result.stopped!.seq} on were not pruned. Run \`buddy audit-log:verify\`.`)
  await log.flush()
  process.exit(stopped.length ? 1 : 0)
}
catch (error) {
  log.error(`Could not prune audit rows: ${error instanceof Error ? error.message : String(error)}`)
  await log.flush()
  process.exit(1)
}
