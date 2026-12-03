import { queueActionOptions } from './options'
import process from 'node:process'
import { log } from '@stacksjs/logging'
import { db } from '@stacksjs/database'
import { describeReservation } from '@stacksjs/queue'

const options = queueActionOptions()
const queueName = options.queue

try {
  log.info('Fetching queue status...\n')

  // Get all jobs grouped by queue
  const allJobs = queueName
    ? await db.selectFrom('jobs').selectAll().where('queue', '=', queueName).execute()
    : await db.selectFrom('jobs').selectAll().execute()

  const failedJobs = queueName
    ? await db.selectFrom('failed_jobs').selectAll().where('queue', '=', queueName).execute()
    : await db.selectFrom('failed_jobs').selectAll().execute()

  // Group jobs by queue
  const queueStats = new Map<string, { pending: number, processing: number, delayed: number }>()

  for (const job of allJobs) {
    const queue = job.queue || 'default'

    if (!queueStats.has(queue)) {
      queueStats.set(queue, { pending: 0, processing: 0, delayed: 0 })
    }

    const stats = queueStats.get(queue)!
    const now = Math.floor(Date.now() / 1000)

    if (job.reserved_at) {
      stats.processing++
    }
    else if (job.available_at && Number(job.available_at) > now) {
      stats.delayed++
    }
    else {
      stats.pending++
    }
  }

  // Group failed jobs by queue
  const failedStats = new Map<string, number>()
  for (const job of failedJobs) {
    const queue = job.queue || 'default'
    failedStats.set(queue, (failedStats.get(queue) || 0) + 1)
  }

  // Display header
  console.log('┌──────────────────────────────────────────────────┬──────────┬────────────┬──────────┬────────┐')
  console.log('│ Queue                                            │ Pending  │ Processing │ Delayed  │ Failed │')
  console.log('├──────────────────────────────────────────────────┼──────────┼────────────┼──────────┼────────┤')

  // Combine all queues
  const allQueues = new Set([...queueStats.keys(), ...failedStats.keys()])

  if (allQueues.size === 0) {
    console.log('│                        No queues found                                                   │')
  }
  else {
    for (const queue of allQueues) {
      const stats = queueStats.get(queue) || { pending: 0, processing: 0, delayed: 0 }
      const failed = failedStats.get(queue) || 0

      const queueDisplay = queue.substring(0, 48).padEnd(48)
      const pendingDisplay = String(stats.pending).padStart(8)
      const processingDisplay = String(stats.processing).padStart(10)
      const delayedDisplay = String(stats.delayed).padStart(8)
      const failedDisplay = String(failed).padStart(6)

      console.log(`│ ${queueDisplay} │${pendingDisplay} │${processingDisplay} │${delayedDisplay} │${failedDisplay} │`)
    }
  }

  console.log('└──────────────────────────────────────────────────┴──────────┴────────────┴──────────┴────────┘')

  // Summary
  const totalPending = Array.from(queueStats.values()).reduce((sum, s) => sum + s.pending, 0)
  const totalProcessing = Array.from(queueStats.values()).reduce((sum, s) => sum + s.processing, 0)
  const totalDelayed = Array.from(queueStats.values()).reduce((sum, s) => sum + s.delayed, 0)
  const totalFailed = Array.from(failedStats.values()).reduce((sum, n) => sum + n, 0)

  console.log(`\nSummary:`)
  console.log(`  Pending: ${totalPending}`)
  console.log(`  Processing: ${totalProcessing}`)
  console.log(`  Delayed: ${totalDelayed}`)
  console.log(`  Failed: ${totalFailed}`)
  console.log(`  Total: ${totalPending + totalProcessing + totalDelayed + totalFailed}`)

  // Running jobs and their leases (stacksjs/stacks#3572). A running job's
  // `reserved_at` is its last heartbeat: the worker renews it every third of
  // the job's lease, so one older than the lease belongs to a worker that has
  // stopped, and the sweep will hand the job to another.
  const running = allJobs.filter(job => job.reserved_at)
  if (running.length > 0) {
    const seconds = (n: number): string => n >= 3600 ? `${Math.floor(n / 3600)}h${String(Math.floor((n % 3600) / 60)).padStart(2, '0')}m` : n >= 60 ? `${Math.floor(n / 60)}m${String(n % 60).padStart(2, '0')}s` : `${n}s`
    console.log('\nRunning:')
    for (const job of running) {
      const lease = describeReservation(job)
      if (!lease)
        continue
      let name = '?'
      try { name = String(JSON.parse(String(job.payload)).jobName ?? '?') }
      catch {}
      const state = lease.expiresInSec >= 0
        ? `lease ${seconds(lease.leaseSec)}, expires in ${seconds(lease.expiresInSec)}`
        : `lease ${seconds(lease.leaseSec)}, OVERDUE by ${seconds(-lease.expiresInSec)} - its worker stopped heartbeating; the sweep will requeue it`
      console.log(`  #${job.id} ${name} on ${job.queue || 'default'} (attempt ${job.attempts}): last heartbeat ${seconds(lease.sinceHeartbeatSec)} ago, ${state}`)
    }
  }

  process.exit(0)
}
catch (error) {
  // The framework's queue uses jobs/failed_jobs tables, but those tables only
  // exist after running `buddy queue:table` and migrating. Surfacing the raw
  // SQLite error here meant `queue:status` exited 1 with a confusing stack
  // trace on every fresh project. Detect the missing-table case and point
  // the user at the right command instead.
  const message = error instanceof Error ? error.message : String(error)
  if (/no such table:\s*(?:jobs|failed_jobs)\b/i.test(message)) {
    // log.* is buffered through the project logger and may not flush before
    // process.exit() in a non-TTY subprocess (the buddy runner pipes stdout).
    // Use direct stdout writes so the user always sees the actionable
    // message, even when running via `buddy queue:status`.
    process.stdout.write('Queue tables are not set up yet.\n')
    process.stdout.write('Run `buddy queue:table` to create the migrations, then `buddy migrate` to apply them.\n')
    process.exit(0)
  }
  await log.error('Failed to get queue status', error)
  process.exit(1)
}
