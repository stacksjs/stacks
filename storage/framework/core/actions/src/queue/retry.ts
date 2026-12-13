import { queueActionOptions } from './options'
import process from 'node:process'
import { log } from '@stacksjs/logging'
import { executeFailedJobs, retryFailedJob } from '@stacksjs/queue'

const options = queueActionOptions()

const jobId = options.id
const all = options.all === 'true'

try {
  if (all) {
    log.info('Retrying all failed jobs...')
    await executeFailedJobs()
    log.success('All failed jobs have been queued for retry')
  }
  else if (jobId) {
    const id = Number.parseInt(jobId, 10)

    if (Number.isNaN(id)) {
      await log.error('Invalid job ID provided')
      process.exit(1)
    }

    log.info(`Retrying failed job ${id}...`)
    await retryFailedJob(id)
    log.success(`Failed job ${id} has been queued for retry`)
  }
  else {
    log.warn('Please provide a job ID or use --all to retry all failed jobs')
    log.info('Usage: buddy queue:retry <id> or buddy queue:retry --all')
    await log.flush()
    process.exit(1)
  }

  process.exit(0)
}
catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  if (/no such table:\s*(?:jobs|failed_jobs)\b|relation\s+["'`]?(?:[\w.]+\.)?(?:jobs|failed_jobs)["'`]?\s+does not exist|table\s+["'`]?(?:[\w.]+\.)?(?:jobs|failed_jobs)["'`]?\s+doesn't exist/i.test(message)) {
    process.stdout.write('Queue tables are not set up yet.\n')
    process.stdout.write('Run `buddy queue:table` to create the migrations, then `buddy migrate` to apply them.\n')
    process.exit(0)
  }
  await log.error('Failed to retry job(s)', error)
  process.exit(1)
}
