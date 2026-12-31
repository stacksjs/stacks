import { queueActionOptions } from './options'
import process from 'node:process'
import { log } from '@stacksjs/logging'
import { db } from '@stacksjs/database'
import { jobRowId } from './job-id'
import { isMissingTable } from '@stacksjs/queue'

const options = queueActionOptions()
const jobId = options.id
const failedFlag = options.failed === 'true'

/** The envelope every dispatch stores: see `JobEnvelope` in `@stacksjs/queue`. */
interface StoredEnvelope {
  jobName?: string
  payload?: unknown
  encrypted?: boolean
  dispatchedAt?: string
  options?: { tries?: number, timeout?: number, backoff?: number | number[], backoffConfig?: Record<string, unknown> }
}

function printPayload(raw: string): void {
  let envelope: StoredEnvelope

  try {
    envelope = JSON.parse(raw) as StoredEnvelope
  }
  catch {
    console.log(`│ Raw: ${raw.substring(0, 58).padEnd(58)} │`)
    return
  }

  const { tries, timeout, backoff, backoffConfig } = envelope.options ?? {}
  console.log(`│ Name:       ${(envelope.jobName ?? 'N/A').padEnd(50)} │`)
  console.log(`│ Dispatched: ${(envelope.dispatchedAt ?? 'N/A').padEnd(50)} │`)
  console.log(`│ Tries:      ${String(tries ?? 'default').padEnd(50)} │`)
  console.log(`│ Timeout:    ${(timeout === undefined ? 'default' : `${timeout}s`).padEnd(50)} │`)
  if (backoffConfig !== undefined)
    console.log(`│ Backoff:    ${JSON.stringify(backoffConfig).substring(0, 50).padEnd(50)} │`)
  else if (backoff !== undefined)
    console.log(`│ Backoff:    ${JSON.stringify(backoff).substring(0, 50).padEnd(50)} │`)

  if (envelope.encrypted) {
    console.log(`│ ${'Parameters: encrypted'.padEnd(62)} │`)
    return
  }

  console.log(`│ ${'Parameters:'.padEnd(62)} │`)
  const lines = (JSON.stringify(envelope.payload ?? null, null, 2)).split('\n')
  for (const line of lines.slice(0, 15))
    console.log(`│   ${line.substring(0, 60).padEnd(60)} │`)
  if (lines.length > 15)
    console.log(`${`│   ... (${lines.length - 15} more lines)`.padEnd(64)} │`)
}

interface JobRecord {
  id: number
  queue: string
  payload: string
  attempts: number
  available_at: number
  reserved_at: number | null
  created_at: string | null
  [key: string]: unknown
}

interface FailedJobRecord {
  id: number
  queue: string
  connection: string
  payload: string
  exception: string
  failed_at: string
  [key: string]: unknown
}

try {
  if (!jobId) {
    await log.error('Please provide a job ID')
    log.info('Usage: buddy queue:inspect --id=<jobId> [--failed]')
    await log.flush()
    process.exit(1)
  }

  const id = await jobRowId(failedFlag ? 'failed_jobs' : 'jobs', jobId)

  if (id === undefined) {
    await log.error(`No ${failedFlag ? 'failed ' : ''}job has the ID ${jobId}`)
    process.exit(1)
  }

  if (failedFlag) {
    // Inspect failed job
    const failedResult = await db.selectFrom('failed_jobs').selectAll().where('id', '=', id).executeTakeFirst()

    if (!failedResult) {
      await log.error(`Failed job with ID ${id} not found`)
      process.exit(1)
    }

    const job = failedResult as unknown as FailedJobRecord

    console.log('\n┌────────────────────────────────────────────────────────────────┐')
    console.log('│                    Failed Job Details                          │')
    console.log('├────────────────────────────────────────────────────────────────┤')
    console.log(`│ ID:         ${String(job.id).padEnd(52)} │`)
    console.log(`│ Queue:      ${(job.queue || 'default').padEnd(52)} │`)
    console.log(`│ Connection: ${(job.connection || 'database').padEnd(52)} │`)
    console.log(`│ Failed At:  ${String(job.failed_at || 'N/A').padEnd(52)} │`)
    console.log('├────────────────────────────────────────────────────────────────┤')
    console.log('│ Exception:                                                     │')
    console.log('├────────────────────────────────────────────────────────────────┤')

    // Display exception with word wrap
    const exception = job.exception || 'Unknown error'
    const lines = exception.match(/.{1,62}/g) || [exception]

    for (const line of lines.slice(0, 20)) {
      console.log(`│ ${line.padEnd(62)} │`)
    }

    if (lines.length > 20) {
      console.log(`│ ... (${lines.length - 20} more lines)`.padEnd(64) + ' │')
    }

    console.log('├────────────────────────────────────────────────────────────────┤')
    console.log('│ Payload:                                                       │')
    console.log('├────────────────────────────────────────────────────────────────┤')

    if (job.payload) {
      printPayload(job.payload)
    }
    else {
      console.log('│ (No payload)                                                   │')
    }

    console.log('└────────────────────────────────────────────────────────────────┘')

    console.log('\nActions:')
    console.log(`  Retry this job: buddy queue:retry ${id}`)
    console.log(`  Delete this job: buddy queue:flush --id=${id}`)
  }
  else {
    // Inspect pending/processing job
    const jobResult = await db.selectFrom('jobs').selectAll().where('id', '=', id).executeTakeFirst()

    if (!jobResult) {
      await log.error(`Job with ID ${id} not found`)
      log.info('Tip: Use --failed flag to inspect failed jobs')
      await log.flush()
      process.exit(1)
    }

    const job = jobResult as unknown as JobRecord

    const now = Math.floor(Date.now() / 1000)
    let status = 'Pending'

    if (job.reserved_at) {
      status = 'Processing'
    }
    else if (job.available_at && job.available_at > now) {
      status = 'Delayed'
    }

    console.log('\n┌────────────────────────────────────────────────────────────────┐')
    console.log('│                       Job Details                              │')
    console.log('├────────────────────────────────────────────────────────────────┤')
    console.log(`│ ID:           ${String(job.id).padEnd(50)} │`)
    console.log(`│ Queue:        ${(job.queue || 'default').padEnd(50)} │`)
    console.log(`│ Status:       ${status.padEnd(50)} │`)
    console.log(`│ Attempts:     ${String(job.attempts || 0).padEnd(50)} │`)
    console.log('├────────────────────────────────────────────────────────────────┤')

    // Timing information
    if (job.available_at) {
      const availableDate = new Date(job.available_at * 1000)
      console.log(`│ Available At: ${availableDate.toISOString().padEnd(50)} │`)
    }

    if (job.reserved_at) {
      const reservedDate = new Date(job.reserved_at * 1000)
      console.log(`│ Reserved At:  ${reservedDate.toISOString().padEnd(50)} │`)
    }

    if (job.created_at) {
      console.log(`│ Created At:   ${String(job.created_at).padEnd(50)} │`)
    }

    console.log('├────────────────────────────────────────────────────────────────┤')
    console.log('│ Payload:                                                       │')
    console.log('├────────────────────────────────────────────────────────────────┤')

    if (job.payload) {
      printPayload(job.payload)
    }
    else {
      console.log('│ (No payload)                                                   │')
    }

    console.log('└────────────────────────────────────────────────────────────────┘')

    if (status === 'Delayed' && job.available_at) {
      const waitTime = job.available_at - now
      console.log(`\nThis job will be available in ${waitTime} second(s)`)
    }
  }

  process.exit(0)
}
catch (error) {
  if (isMissingTable(error, ['jobs', 'failed_jobs'])) {
    process.stdout.write('Queue tables are not set up yet.\n')
    process.stdout.write('Run `buddy queue:table` to create the migrations, then `buddy migrate` to apply them.\n')
    process.exit(0)
  }

  await log.error('Failed to inspect job', error)
  process.exit(1)
}
