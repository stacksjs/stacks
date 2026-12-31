import { queueActionOptions } from './options'
import process from 'node:process'
import { log } from '@stacksjs/logging'
import { jobRowId } from './job-id'
import { retryDeadLetterJob } from '@stacksjs/queue'

const options = queueActionOptions()
const idArg = options.id

if (!idArg) {
  await log.error('Usage: buddy queue:dlq --retry --id=<id>')
  process.exit(1)
}

try {
  const id = await jobRowId('dead_letter_jobs', idArg)

  if (id === undefined) {
    await log.error(`No dead-letter job has the ID ${idArg}`)
    process.exit(1)
  }

  const ok = await retryDeadLetterJob(id)

  if (!ok) {
    await log.error(`Dead-letter job ${id} not found (or DLQ table missing)`)
    process.exit(1)
  }

  log.success(`Re-enqueued dead-letter job ${id}`)
  await log.flush()
  process.exit(0)
}
catch (error) {
  await log.error('Failed to re-enqueue dead-letter job', error)
  process.exit(1)
}
