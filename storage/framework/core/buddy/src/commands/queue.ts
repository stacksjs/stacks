import type { CLI, CliQueueOptions } from '@stacksjs/types'
import process from 'node:process'
import { lazyRunAction as runAction } from '../lazy-action'
import { intro, log, onUnknownSubcommand, outro } from '@stacksjs/cli'
import { Action } from '@stacksjs/enums'
import { ExitCode } from '@stacksjs/types'
import { resultFailed } from '../result'

export function queue(buddy: CLI): void {
  const descriptions = {
    project: 'Target a specific project',
    queue: 'Specify queue name',
    verbose: 'Enable verbose output',
    id: 'Job or batch ID',
    all: 'Apply to all items',
    force: 'Force the operation without confirmation',
    connection: 'Queue connection to use',
    concurrency: 'Number of concurrent workers',
  }

  buddy
    .command('queue:work', 'Start processing jobs on the queue')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('-q, --queue [queue]', descriptions.queue, { default: false })
    .option('-c, --connection [connection]', descriptions.connection, { default: false })
    .option('--concurrency [concurrency]', descriptions.concurrency, { default: '1' })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: CliQueueOptions & { concurrency?: string }) => {
      log.debug('Running `buddy queue:work` ...', options)

      // Graceful shutdown for queue workers (stacksjs/stacks#1872 Q-10,
      // corrected in #1984). The worker loop runs in a SPAWNED CHILD
      // (`runAction(Action.QueueWork)` → `bun queue/work.ts`), so the drain has
      // to happen in that child — which now installs its own SIGTERM/SIGINT
      // handler that calls `stopProcessor()` (see actions/src/queue/work.ts).
      // Previously THIS parent process called `stopProcessor()` in-process,
      // draining an empty state while the child was killed mid-handle. Under a
      // terminal Ctrl+C (SIGINT → process group) or systemd's default
      // KillMode=control-group (SIGTERM → cgroup) the child receives the signal
      // directly and drains. This handler's job is only to keep the parent
      // alive so the awaited `runAction` can observe the child's graceful exit,
      // with a backstop that force-exits if the child overruns its grace.
      // runAction opts this child into exec's signal forwarding, so supervisors
      // that signal only buddy also reach the worker's drain handler (#3038).
      const SHUTDOWN_GRACE_MS = Number(process.env.STACKS_QUEUE_SHUTDOWN_GRACE_MS) || 10_000
      const PARENT_BACKSTOP_MS = SHUTDOWN_GRACE_MS + 5_000
      let shuttingDown = false
      const onSignal = (signal: NodeJS.Signals) => {
        if (shuttingDown) return
        shuttingDown = true
        log.info(`[queue] Received ${signal}; waiting for the worker to drain…`)
        setTimeout(() => {
          // Written synchronously: `process.exit` on the next line would
          // otherwise kill the process before the async logger flushed, and a
          // forced shutdown would report no reason at all.
          console.error('[queue] Worker drain overran its window - forcing shutdown.')
          process.exit(ExitCode.FatalError)
        }, PARENT_BACKSTOP_MS).unref()
      }
      process.on('SIGINT', () => onSignal('SIGINT'))
      process.on('SIGTERM', () => onSignal('SIGTERM'))

      const perf = await intro('buddy queue:work')
      const result = await runAction(Action.QueueWork, options)

      if (resultFailed(result)) {
        await outro(
          'While running the queue:work command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      process.exit(ExitCode.Success)
    })

  buddy
    .command('queue:failed', 'List all failed jobs')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('-q, --queue [queue]', descriptions.queue, { default: false })
    .option('--since [duration]', 'Only show jobs failed since (e.g. 1h, 30m, 2d)', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: CliQueueOptions) => {
      log.debug('Running `buddy queue:failed` ...', options)

      const perf = await intro('buddy queue:failed')
      const result = await runAction(Action.QueueFailed, options)

      if (resultFailed(result)) {
        await outro(
          'While running the queue:failed command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro('Listed all failed jobs', {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('queue:retry [id]', 'Retry failed jobs')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('-q, --queue [queue]', descriptions.queue, { default: false })
    .option('--all', descriptions.all, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (id: string | undefined, options: CliQueueOptions) => {
      log.debug('Running `buddy queue:retry` ...', options)

      if (!id && !options.all) {
        await log.error('Pass a failed job ID (`buddy queue:retry <id>`) or `--all` to retry all failed jobs.')
        await log.flush()
        process.exit(ExitCode.InvalidArgument)
      }

      const perf = await intro('buddy queue:retry')
      const result = await runAction(Action.QueueRetry, { ...options, id })

      if (resultFailed(result)) {
        await outro(
          'While running the queue:retry command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      const message = options.all ? 'Retried all failed jobs' : `Retried failed job ${id}`
      await outro(message, {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('queue:clear', 'Clear all jobs from the queue')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('-q, --queue [queue]', descriptions.queue, { default: false })
    .option('--force', descriptions.force, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: CliQueueOptions) => {
      log.debug('Running `buddy queue:clear` ...', options)

      const perf = await intro('buddy queue:clear')
      const result = await runAction(Action.QueueClear, options)

      if (resultFailed(result)) {
        await outro(
          'While running the queue:clear command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      const queueName = options.queue || 'default'
      await outro(`Cleared all jobs from the "${queueName}" queue`, {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('queue:list', 'List queued jobs (flat row view, filterable by queue/status)')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('-q, --queue [queue]', descriptions.queue, { default: false })
    .option('--status [status]', 'Filter by pending | reserved | delayed', { default: false })
    .option('--limit [limit]', 'Maximum rows to display (default 50)', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: CliQueueOptions) => {
      log.debug('Running `buddy queue:list` ...', options)

      const perf = await intro('buddy queue:list')
      const result = await runAction(Action.QueueList, options)

      if (resultFailed(result)) {
        await outro(
          'While running the queue:list command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro('Listed queued jobs', {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('queue:status', 'Display the status of queue workers')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('-q, --queue [queue]', descriptions.queue, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: CliQueueOptions) => {
      log.debug('Running `buddy queue:status` ...', options)

      const perf = await intro('buddy queue:status')
      const result = await runAction(Action.QueueStatus, options)

      if (resultFailed(result)) {
        await outro(
          'While running the queue:status command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro('Queue status displayed', {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('queue:flush', 'Delete all failed jobs')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('-q, --queue [queue]', descriptions.queue, { default: false })
    .option('--force', descriptions.force, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: CliQueueOptions) => {
      log.debug('Running `buddy queue:flush` ...', options)

      const perf = await intro('buddy queue:flush')
      const result = await runAction(Action.QueueFlush, options)

      if (resultFailed(result)) {
        await outro(
          'While running the queue:flush command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro('Flushed all failed jobs', {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  // ===========================================================================
  // DLQ + poison + circuit-breaker CLI (stacksjs/stacks#1885)
  // ===========================================================================
  buddy
    .command('queue:dlq', 'List, retry, or purge dead-letter jobs (jobs that re-failed after retry)')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('-q, --queue [queue]', descriptions.queue, { default: false })
    .option('--reason [reason]', 'Filter by reason (repeat-failure | poison-detected | circuit-broken | manual)', { default: false })
    .option('--since [duration]', 'Only show rows dead-lettered since (e.g. 1h, 30m, 2d)', { default: false })
    .option('--limit [limit]', 'Maximum rows to display (default 100)', { default: false })
    .option('--retry', 'Re-enqueue a dead-letter job back into its queue', { default: false })
    .option('--id [id]', 'Dead-letter row id to retry (with --retry)', { default: false })
    .option('--purge', 'Delete dead-letter rows older than the retention window', { default: false })
    .option('--older-than-days [days]', 'Retention window in days for --purge (default 30)', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy queue:dlq')
    .example('buddy queue:dlq --retry --id 42')
    .example('buddy queue:dlq --purge --older-than-days 30')
    .action(async (options: CliQueueOptions & { retry?: boolean, purge?: boolean }) => {
      if (options.retry && options.purge) {
        await log.error('Choose either --retry or --purge, not both.')
        process.exit(ExitCode.InvalidArgument)
      }

      if (options.retry) {
        log.debug('Running `buddy queue:dlq --retry` ...', options)
        const perf = await intro('buddy queue:dlq --retry')
        const result = await runAction(Action.QueueDlqRetry, options)
        if (resultFailed(result)) {
          await outro('While running queue:dlq --retry there was an issue', { startTime: perf, useSeconds: true }, result.error)
          process.exit(ExitCode.FatalError)
        }
        await outro('Re-enqueued dead-letter job', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }

      if (options.purge) {
        log.debug('Running `buddy queue:dlq --purge` ...', options)
        const perf = await intro('buddy queue:dlq --purge')
        const result = await runAction(Action.QueueDlqPurge, options)
        if (resultFailed(result)) {
          await outro('While running queue:dlq --purge there was an issue', { startTime: perf, useSeconds: true }, result.error)
          process.exit(ExitCode.FatalError)
        }
        await outro('Purged dead-letter rows', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }

      log.debug('Running `buddy queue:dlq` ...', options)
      const perf = await intro('buddy queue:dlq')
      const result = await runAction(Action.QueueDlq, options)
      if (resultFailed(result)) {
        await outro('While running queue:dlq there was an issue', { startTime: perf, useSeconds: true }, result.error)
        process.exit(ExitCode.FatalError)
      }
      await outro('Listed dead-letter jobs', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('queue:quarantine', 'List quarantined jobs (or --add a manual quarantine)')
    .option('--add [jobName]', 'Manually quarantine a job class', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: CliQueueOptions) => {
      log.debug('Running `buddy queue:quarantine` ...', options)
      const perf = await intro('buddy queue:quarantine')
      const result = await runAction(Action.QueueQuarantine, options)
      if (resultFailed(result)) {
        await outro('While running queue:quarantine there was an issue', { startTime: perf, useSeconds: true }, result.error)
        process.exit(ExitCode.FatalError)
      }
      await outro('queue:quarantine done', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('queue:unquarantine', 'Lift the quarantine on a job class')
    .option('--name [name]', 'Job class name to unquarantine', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: CliQueueOptions) => {
      log.debug('Running `buddy queue:unquarantine` ...', options)
      const perf = await intro('buddy queue:unquarantine')
      const result = await runAction(Action.QueueUnquarantine, options)
      if (resultFailed(result)) {
        await outro('While running queue:unquarantine there was an issue', { startTime: perf, useSeconds: true }, result.error)
        process.exit(ExitCode.FatalError)
      }
      await outro('Unquarantined', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  // queue:unlock - Clear a unique job's lock by hand (stacksjs/stacks#3571)
  buddy
    .command('queue:unlock <job> [key]', 'Release a unique job\'s lock so the next dispatch queues (all of its locks without a key)')
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (job: string, key: string | undefined, options: CliQueueOptions) => {
      log.debug('Running `buddy queue:unlock` ...', options)
      const perf = await intro('buddy queue:unlock')
      const result = await runAction(Action.QueueUnlock, { ...options, name: job, ...(key === undefined ? {} : { key }) })
      if (resultFailed(result)) {
        await outro('While running queue:unlock there was an issue', { startTime: perf, useSeconds: true }, result.error)
        process.exit(ExitCode.FatalError)
      }
      await outro('Unlocked', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('queue:pause', 'Manually pause a queue (circuit-breaker)')
    .option('-q, --queue [name]', 'Queue name to pause', { default: false })
    .option('--for [seconds]', 'Pause duration in seconds (default 300)', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: CliQueueOptions) => {
      log.debug('Running `buddy queue:pause` ...', options)
      const perf = await intro('buddy queue:pause')
      const result = await runAction(Action.QueuePause, options)
      if (resultFailed(result)) {
        await outro('While running queue:pause there was an issue', { startTime: perf, useSeconds: true }, result.error)
        process.exit(ExitCode.FatalError)
      }
      await outro('Paused queue', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('queue:resume', 'Resume a paused queue (circuit-breaker)')
    .option('-q, --queue [name]', 'Queue name to resume', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: CliQueueOptions) => {
      log.debug('Running `buddy queue:resume` ...', options)
      const perf = await intro('buddy queue:resume')
      const result = await runAction(Action.QueueResume, options)
      if (resultFailed(result)) {
        await outro('While running queue:resume there was an issue', { startTime: perf, useSeconds: true }, result.error)
        process.exit(ExitCode.FatalError)
      }
      await outro('Resumed queue', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('queue:table', 'Create a migration for the jobs database table')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: CliQueueOptions) => {
      log.debug('Running `buddy queue:table` ...', options)

      const perf = await intro('buddy queue:table')
      const result = await runAction(Action.QueueTable, options)

      if (resultFailed(result)) {
        await outro(
          'While running the queue:table command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro('Jobs table migration created', {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('queue:monitor', 'Monitor queue status in real-time')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('-q, --queue [queue]', descriptions.queue, { default: false })
    .option('-i, --interval [interval]', 'Refresh interval in milliseconds', { default: '2000' })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: CliQueueOptions & { interval?: string }) => {
      log.debug('Running `buddy queue:monitor` ...', options)

      const result = await runAction(Action.QueueMonitor, options)

      if (resultFailed(result)) {
        await log.error('While running the queue:monitor command, there was an issue', result.error)
        process.exit(ExitCode.FatalError)
      }

      process.exit(ExitCode.Success)
    })

  buddy
    .command('queue:inspect [id]', 'Inspect a specific job')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--failed', 'Inspect a failed job', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (id: string | undefined, options: CliQueueOptions & { failed?: boolean }) => {
      log.debug('Running `buddy queue:inspect` ...', options)

      const perf = await intro('buddy queue:inspect')
      const result = await runAction(Action.QueueInspect, { ...options, id })

      if (resultFailed(result)) {
        await outro(
          'While running the queue:inspect command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro('Job inspection complete', {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('queue:schedule', 'Start or list the job scheduler for cron-based queue jobs')
    .option('--list', 'List all scheduled queue jobs instead of starting the scheduler', { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy queue:schedule')
    .example('buddy queue:schedule --list')
    .action(async (options: CliQueueOptions & { list?: boolean }) => {
      if (options.list) {
        log.debug('Running `buddy queue:schedule --list` ...', options)

        const perf = await intro('buddy queue:schedule --list')
        const result = await runAction(Action.QueueScheduleList, options)

        if (resultFailed(result)) {
          await outro(
            'While running the queue:schedule --list command, there was an issue',
            { startTime: perf, useSeconds: true },
            result.error,
          )
          process.exit(ExitCode.FatalError)
        }

        await outro('Listed all scheduled jobs', {
          startTime: perf,
          useSeconds: true,
        })
        process.exit(ExitCode.Success)
      }

      log.debug('Running `buddy queue:schedule` ...', options)

      const result = await runAction(Action.QueueSchedule, options)

      if (resultFailed(result)) {
        await log.error('While running the queue:schedule command, there was an issue', result.error)
        process.exit(ExitCode.FatalError)
      }

      process.exit(ExitCode.Success)
    })

  buddy
    .command('queue:forget <id>', 'Delete a failed queue job by ID or UUID')
    .example('buddy queue:forget 42')
    .example('buddy queue:forget 550e8400-e29b-41d4-a716-446655440000')
    .action(async (id: string) => {
      log.debug('Running `buddy queue:forget` ...', { id })
      const perf = await intro('buddy queue:forget')

      try {
        const { forgetFailedJob } = await import('@stacksjs/queue')
        const removed = await forgetFailedJob(id)

        if (!removed) {
          await log.error(`No failed job found with ID "${id}".`)
          process.exit(ExitCode.FatalError)
        }

        log.success(`Failed job "${id}" deleted successfully.`)
        await outro(`Deleted failed job ${id}`, { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to forget failed job:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('queue:prune-failed', 'Prune stale entries from the failed jobs table')
    .option('--hours [hours]', 'Number of hours to retain failed jobs (0 prunes all)', { default: '24' })
    .example('buddy queue:prune-failed')
    .example('buddy queue:prune-failed --hours 48')
    .example('buddy queue:prune-failed --hours 0')
    .action(async (options: { hours?: string | number }) => {
      log.debug('Running `buddy queue:prune-failed` ...', options)
      const perf = await intro('buddy queue:prune-failed')

      try {
        const hours = Number(options.hours ?? 24)
        if (!Number.isFinite(hours) || hours < 0) {
          await log.error(`Invalid --hours value "${options.hours}": expected a non-negative number.`)
          process.exit(ExitCode.InvalidArgument)
        }

        const { pruneFailedJobs } = await import('@stacksjs/queue')
        const pruned = await pruneFailedJobs(hours)

        log.success(`Pruned ${pruned} failed job(s)${hours > 0 ? ` older than ${hours} hour(s)` : ''}.`)
        await outro(`Pruned ${pruned} failed job(s)`, { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to prune failed jobs:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('queue:restart', 'Signal all running queue workers to gracefully restart after their current job')
    .option('--json', 'Output restart signal metadata as JSON', { default: false })
    .example('buddy queue:restart')
    .example('buddy queue:restart --json')
    .action(async (options: { json?: boolean }) => {
      log.debug('Running `buddy queue:restart` ...', options)
      const perf = options.json ? undefined : await intro('buddy queue:restart')

      try {
        const { signalQueueRestart } = await import('@stacksjs/queue')
        const timestampMs = await signalQueueRestart()
        const restartedAt = new Date(timestampMs).toISOString()

        if (options.json) {
          process.stdout.write(`${JSON.stringify({ restarted: true, timestampMs, restartedAt }, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        log.success(`Broadcasting queue restart signal (${restartedAt}).`)
        await outro('Queue restart signal sent', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to broadcast queue restart signal:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('queue:prune-batches', 'Prune stale entries from the job batches table')
    .option('--hours <n>', 'Number of hours to retain finished batches (default: 24)', { default: '24' })
    .option('--json', 'Output prune result as JSON', { default: false })
    .example('buddy queue:prune-batches')
    .example('buddy queue:prune-batches --hours 48 --json')
    .action(async (options: { hours?: string | number, json?: boolean }) => {
      log.debug('Running `buddy queue:prune-batches` ...', options)
      const perf = options.json ? undefined : await intro('buddy queue:prune-batches')

      try {
        const hours = Number(options.hours ?? 24)
        if (!Number.isFinite(hours) || hours < 0) {
          await log.error(`Invalid --hours value "${options.hours}": expected a non-negative number.`)
          process.exit(ExitCode.InvalidArgument)
        }

        const { pruneJobBatches } = await import('@stacksjs/queue')
        const pruned = await pruneJobBatches(hours)

        if (options.json) {
          process.stdout.write(`${JSON.stringify({ pruned, hours }, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        log.success(`Pruned ${pruned} job batch(es)${hours > 0 ? ` older than ${hours} hour(s)` : ''}.`)
        await outro(`Pruned ${pruned} job batch(es)`, { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to prune job batches:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  onUnknownSubcommand(buddy, "queue")
}
