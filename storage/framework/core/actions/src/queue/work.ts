import { queueActionOptions } from './options'
import process from 'node:process'
import { log } from '@stacksjs/logging'
import { startProcessor, stopProcessor } from '@stacksjs/queue'
import { injectGlobalAutoImports } from '@stacksjs/server'

let options: Record<string, string>

try {
  options = queueActionOptions()
}
catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`${message}\n`)
  await log.error(message)
  process.exit(1)
}

// Prevent unhandled rejections from crashing the worker once started
process.on('unhandledRejection', (reason) => {
  log.error(`Unhandled Rejection in queue worker: ${reason}`)
})

process.on('uncaughtException', (error) => {
  console.error(`[queue] Fatal uncaughtException in queue worker: ${error?.stack ?? error?.message ?? String(error)}`)
  // Do not continue running with corrupted process state; initiate graceful drain & exit non-zero.
  void gracefulShutdown('SIGTERM').finally(() => process.exit(1))
})

// Graceful shutdown (stacksjs/stacks#1984). The worker loop runs in THIS
// spawned child process — `buddy queue:work` spawns it via runAction — so the
// drain has to happen HERE, where `workerRunning`/`inFlightJobs` actually live.
// Previously only the parent buddy CLI installed a SIGTERM/SIGINT handler, and
// its `stopProcessor()` ran against an empty in-process state while this child
// was terminated mid-`handle()`, abandoning in-flight jobs until the next
// worker's reservation sweep (up to an hour). A terminal Ctrl+C (SIGINT to the
// process group) and systemd's default `KillMode=control-group` (SIGTERM to the
// cgroup) both deliver the signal directly to this process, so drain on it:
// stop the poll loop and let in-flight jobs finish within the grace window; any
// still running past it are reclaimed by the reservation sweep.
const SHUTDOWN_GRACE_MS = Number(process.env.STACKS_QUEUE_SHUTDOWN_GRACE_MS) || 10_000
let shuttingDown = false

async function gracefulShutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown)
    return

  shuttingDown = true
  log.info(`[queue] Worker received ${signal}, draining in-flight jobs (max ${SHUTDOWN_GRACE_MS / 1000}s)…`)
  // Hard backstop: a wedged handler must not hold the worker open forever.
  setTimeout(() => {
    // Synchronous for the same reason as the parent's backstop: the exit
    // below outruns the async logger, and this is the only line that says why
    // the worker died.
    console.error('[queue] Drain window exceeded - forcing worker exit.')
    process.exit(1)
  }, SHUTDOWN_GRACE_MS + 2_000).unref()

  try {
    await stopProcessor({ graceMs: SHUTDOWN_GRACE_MS })
  }
  catch (error) {
    await log.error('[queue] Error while draining worker on shutdown:', error)
  }

  process.exit(0)
}

process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM') })
process.on('SIGINT', () => { void gracefulShutdown('SIGINT') })

const queue = options.queue
const concurrency = Number(options.concurrency) || 1

/** A limit from the command line: a whole number, 0 or absent for none. */
function limitOption(name: 'maxJobs' | 'maxTime' | 'memory', flag: string): number | undefined {
  const value = options[name]
  if (value === undefined)
    return undefined

  if (!/^\d+$/.test(value)) {
    process.stderr.write(`${flag} takes a whole number, got "${value}"\n`)
    process.exit(1)
  }

  return Number(value)
}

const limits = {
  stopWhenEmpty: options.stopWhenEmpty === 'true',
  maxJobs: limitOption('maxJobs', '--max-jobs'),
  maxMemoryMb: limitOption('memory', '--memory'),
  maxTimeSeconds: limitOption('maxTime', '--max-time'),
}

// Jobs are application code, and a job that saves a model or dispatches an
// event needs the application's listeners in THIS process - the worker, not
// whichever process queued the job. Same boot as the HTTP server and the
// scheduler, before the first job is taken.
await injectGlobalAutoImports()

log.info(`Starting queue worker with ${concurrency} concurrent worker(s)...`)

const result = await startProcessor(queue, {
  concurrency,
  connection: options.connection,
  ...limits,
})

if (result.isErr) {
  await log.error('Failed to start queue worker:', result.error)
  process.exit(1)
}

// The processor returns once it has stopped taking jobs and those it had are
// done. On a signal the handler above ends the process. Otherwise the worker
// stopped itself, for `queue:restart` or a limit, and has to exit: whatever
// supervises it starts a fresh one only when it does.
if (shuttingDown)
  await new Promise(() => {})
await stopProcessor({ graceMs: SHUTDOWN_GRACE_MS })
await log.flush()
process.exit(0)
