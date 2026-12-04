import process from 'node:process'
import { log } from '@stacksjs/logging'
import { pruneRetainedData } from '@stacksjs/orm'

// The scheduler's daily retention run (stacksjs/stacks#3618): every model's
// `traits.gdpr.retention`, and the retention the framework gives its activity
// feed and request log (`logging.activityRetentionDays`,
// `logging.requestRetentionDays`, which a compliance profile fills in). The
// same work as `buddy gdpr:prune`, recorded in gdpr_requests as the
// scheduler's.
try {
  const result = await pruneRetainedData({ actor: 'scheduler' })
  for (const change of result.changes.filter(entry => entry.changed > 0))
    log.success(`${change.action === 'anonymize' ? 'Anonymized' : 'Deleted'} ${change.changed} ${change.table} row${change.changed === 1 ? '' : 's'} past retention`)
  if (result.skipped.length)
    log.info(`Tables with a retention that this database does not have: ${result.skipped.join(', ')}`)
  if (!result.changes.some(change => change.changed > 0))
    log.info(result.changes.length ? 'No rows are past retention.' : 'No model has a retention.')
}
catch (error) {
  log.error(`Could not apply retention: ${error instanceof Error ? error.message : String(error)}`)
  await log.flush()
  process.exit(1)
}

await log.flush()
process.exit(0)
