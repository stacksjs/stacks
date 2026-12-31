import { persistWorkerSnapshot, pruneWorkerSnapshots } from './worker-monitor'
import { batchMembershipId } from './batch-payload'
import type { DatabaseJobRow, QueueWriteRunner } from './claim'
import { claimPendingJobs } from './claim'
import { resolveQueueDriver } from './driver'
import { forgetMessageHolds, messageHolds, recordMessageHold } from './message-holds'
/**
 * Queue Worker Functions
 *
 * Functions for managing queue workers and processing jobs.
 * Supports both database and Redis (bun-queue) drivers.
 */

import type { Result } from '@stacksjs/error-handling'
import { err, ok } from '@stacksjs/error-handling'
import { isScrubbingEnabled, isTracingExporterEnabled, log, parseTraceparent, report, runWithTraceContext, scrubValue, withSpan } from '@stacksjs/logging'
import process from 'node:process'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { UniqueLockClaim } from './unique-lock'
import { claimFromEnvelope, holdUniqueLock, releaseUniqueLock, renewUniqueLock } from './unique-lock'
import { advanceJobChain, failJobChain } from './chain'
import type { JobEnvelope } from './envelope'
import { decryptEnvelopePayload, parseEnvelope } from './envelope'
import type { JobMiddleware } from './middleware'
import { JobPermanentFailError, JobReleasedError } from './middleware'
import { updatedRowCount } from './utils'
import { captureProcessLeaseOwner, processLeaseOwnerStatus } from './process-owner'
import { getReservationTtlSec, readJobLeaseSec } from './lease'
import { JobSlots, rotate } from './job-slots'
import type { BackoffSettings } from './backoff'
import { backoffConfigDelayMs, backoffSettings, retryDelaySeconds } from './backoff'
import { deliverPayload, payloadForRetry, storedConnection } from './delivery'
import { hasQueueEventListeners, raiseQueueError, raiseQueueEvent } from './events'
import { recordJobObservability, runInJobScopes } from './observability'
import { createPauseCheck, recordCircuitOutcome } from './pause'
import type { QueueRestartOptions } from './restart'
import { shouldWorkerRestart } from './restart'

export { applyRetryJitter, retryDelaySeconds } from './backoff'

/**
 * Keep a RUNNING worker alive through a failure in one job.
 *
 * Installed by {@link startProcessor}, deliberately not at module scope. These
 * handlers swallow the error — that is right for a long-lived worker, which
 * should log a bad job and carry on, and catastrophic for anything else,
 * because `process.on('uncaughtException')` is process-wide and the last
 * handler registered wins the decision to keep going.
 *
 * At module scope they applied to every process that imported anything from
 * this package, including one-shot CLI commands. `buddy typecheck` on a
 * consumer app failed its `tsc` run, threw, had the throw swallowed here, and
 * then simply never exited: a file watcher held the event loop open, so the
 * process sat idle forever. In CI that is not a failed step, it is a job that
 * hangs until someone notices — one ran for an hour before it was cancelled,
 * having deployed nothing, while reporting itself in progress the whole time.
 *
 * Idempotent: `startProcessor` can be called more than once in a process, and
 * registering these twice would leak listeners.
 */
let workerCrashHandlersInstalled = false

function installWorkerCrashHandlers(): void {
  if (workerCrashHandlersInstalled)
    return

  workerCrashHandlersInstalled = true

  process.on('unhandledRejection', (reason, _promise) => {
    report(reason, { label: '[Queue] Unhandled Rejection', reportClientErrors: true })
  })

  process.on('uncaughtException', (error) => {
    report(error, { label: '[Queue] Uncaught Exception', reportClientErrors: true })
  })
}

// Environment variables

// Worker state
let activeJobCount = 0
let workerRunning = false
let workerId = ''
let workerStartedAtMs = 0
let workerRestartDetected = false
/** The connection this worker was told to serve, when that is not the app's default. */
let workerConnection: string | undefined

/** When a worker stops by itself, so its supervisor starts a fresh one. `0` or unset is no limit. */
export interface WorkerLimits {
  /** Stop after starting this many jobs. */
  maxJobs?: number
  /** Stop once the process uses more than this many MB, after at least one job. */
  maxMemoryMb?: number
  /** Stop after this many seconds. */
  maxTimeSeconds?: number
  /**
   * Stop once no job is left: none running here, none due, and none waiting
   * for its next try. A job another worker runs, or one scheduled for later,
   * does not keep this one up.
   */
  stopWhenEmpty?: boolean
}

let workerLimits: WorkerLimits = {}
let workerJobsStarted = 0

function remainingWorkerJobs(): number {
  return workerLimits.maxJobs ? Math.max(0, workerLimits.maxJobs - workerJobsStarted) : Number.POSITIVE_INFINITY
}

function processMemoryMb(): number {
  return Math.round(process.memoryUsage.rss() / 1024 / 1024)
}

/** Which limit this worker has reached, if any. */
function reachedWorkerLimit(): string | undefined {
  const { maxJobs, maxMemoryMb, maxTimeSeconds } = workerLimits
  if (maxJobs && workerJobsStarted >= maxJobs)
    return `it has started ${workerJobsStarted} of ${maxJobs} job(s)`
  // Not before the first job: a limit below what the worker needs to start
  // would otherwise stop every replacement too, without a job getting done.
  if (maxMemoryMb && workerJobsStarted > 0 && processMemoryMb() > maxMemoryMb)
    return `it uses ${processMemoryMb()} of ${maxMemoryMb} MB`
  if (maxTimeSeconds && Date.now() - workerStartedAtMs >= maxTimeSeconds * 1000)
    return `it has run for its ${maxTimeSeconds} second(s)`

  return undefined
}

let activeRestartOptions: QueueRestartOptions | undefined

/**
 * Whether a worker started with `--stop-when-empty` has nothing left to do.
 * Asked only after a round that found no job. A job that queues another does
 * so before its slot is free, so the follow-up is always seen by `waiting`.
 */
async function stopsNow(running: boolean, waiting: () => Promise<boolean> | boolean): Promise<boolean> {
  if (!workerRunning || !workerLimits.stopWhenEmpty || running || await waiting())
    return false

  workerRunning = false
  log.info('[queue] Stopping this worker because its queue is empty')
  return true
}

async function checkRestartSignal(): Promise<boolean> {
  if (!workerRunning)
    return true

  if (workerStartedAtMs > 0 && await shouldWorkerRestart(workerStartedAtMs, activeRestartOptions)) {
    workerRestartDetected = true
    workerRunning = false
    log.info('[queue] Restart signal detected; stopping worker cleanly for reload')
    return true
  }

  const limit = reachedWorkerLimit()

  if (limit) {
    workerRunning = false
    log.info(`[queue] Stopping this worker because ${limit}`)
    return true
  }

  return false
}

/**
 * In-flight job promises currently being awaited by the worker loop.
 * Tracked so `stopProcessor()` can wait for them to settle within the
 * grace window before the process exits — a hard kill mid-`handle()`
 * leaves the job stuck in `reserved_at` and (if past max attempts)
 * loses customer data. See stacksjs/stacks#1872 Q-10.
 */
const inFlightJobs = new Set<Promise<unknown>>()
// A claim can commit after shutdown begins but before a handler is registered.
// Track the whole claim-to-handler handoff so the drain cannot return in that gap.
const inFlightDatabaseBatches = new Set<Promise<unknown>>()

/** When a reserve failure was last reported, per queue. Bounded to avoid unbounded growth. */
const MAX_RESERVE_ERROR_ENTRIES = 500
const reserveErrorLoggedAt = new Map<string, number>()

function recordReserveErrorLogged(queueName: string, now: number): void {
  reserveErrorLoggedAt.delete(queueName)

  if (reserveErrorLoggedAt.size >= MAX_RESERVE_ERROR_ENTRIES) {
    // Prune stale entries (> 60s old) first, then evict oldest if still at capacity.
    for (const [k, ts] of reserveErrorLoggedAt) {
      if (now - ts > 60_000) reserveErrorLoggedAt.delete(k)
    }

    while (reserveErrorLoggedAt.size >= MAX_RESERVE_ERROR_ENTRIES) {
      const oldest = reserveErrorLoggedAt.keys().next().value
      if (oldest === undefined) break

      reserveErrorLoggedAt.delete(oldest)
    }
  }

  reserveErrorLoggedAt.set(queueName, now)
}

let reservationScanAfter = 0

/**
 * The payload a claim writes: the envelope plus the claiming process (so the
 * sweep can release a positively dead owner's job at once) and, when the job
 * has one, its own lease in seconds (stacksjs/stacks#3572).
 *
 * The lease is resolved here, once - the dispatch's `lease` first, then the
 * job file's - and stamped on the row as `_queueLeaseSec`, so the sweep, which
 * may run in any worker process, reads every job's TTL from the row itself.
 */
async function claimPayload(payload: string): Promise<string> {
  const owner = captureProcessLeaseOwner()

  try {
    const envelope = JSON.parse(payload)
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return payload

    const { jobDefaults, validLease } = await import('./job')
    const lease = validLease(envelope.options?.lease)
      ?? (typeof envelope.jobName === 'string' ? (await jobDefaults(envelope.jobName)).lease : undefined)
    if (!owner && !lease) return payload

    return JSON.stringify({
      ...envelope,
      ...(owner ? { _queueProcessOwner: owner } : {}),
      ...(lease ? { _queueLeaseSec: lease.ttlSeconds } : {}),
    })
  }
  catch { return payload }
}


/**
 * How many times past its `tries` a job is started again because its worker
 * died under it. A crash says nothing about the job, so it is recovered even
 * with `tries: 1`, but a job that takes its worker down every time has to stop.
 */
const MAX_CRASH_RECOVERIES = 3

/** Thrown for a job whose workers never got to report how it went. */
class JobAttemptsExhaustedError extends Error {
  readonly nonRetryable = true

  constructor(jobName: string, attempts: number) {
    super(`${jobName} was started ${attempts} time(s) and never finished: its worker stopped or was killed each time. Not starting it again.`)
    this.name = 'JobAttemptsExhaustedError'
  }
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

/**
 * Track a job promise so {@link stopProcessor} can await it. The
 * promise is removed from the set when it settles (regardless of
 * outcome) so the set stays bounded.
 */
function trackInFlight<T>(promise: Promise<T>, pending = inFlightJobs): Promise<T> {
  if (pending === inFlightJobs)
    workerJobsStarted++
  pending.add(promise)
  promise.then(() => pending.delete(promise), () => pending.delete(promise))
  return promise
}


/**
 * Sweep frequency — how often the database loop checks for orphaned
 * reservations. Default 60s; override via
 * `STACKS_QUEUE_SWEEP_INTERVAL_SEC`. Cheap (one indexed look), so
 * running it frequently is fine.
 */
function getSweepIntervalMs(): number {
  const raw = process.env.STACKS_QUEUE_SWEEP_INTERVAL_SEC
  const n = raw === undefined ? Number.NaN : Number.parseInt(raw, 10)
  return (Number.isFinite(n) && n > 0 ? n : 60) * 1000
}

/**
 * Release any job whose `reserved_at` is older than the reservation
 * TTL — its worker presumably died mid-handle and the row is stuck.
 * Resets `reserved_at` to null and bumps `available_at` to now so the
 * next poll re-fetches it. Attempts counter is left intact (the row
 * already counted the original try; the next pickup will increment
 * again per the standard atomic-claim path).
 *
 * Returns the number of rows requeued — caller logs the count when
 * non-zero so the operator notices recurring crash patterns.
 *
 * See stacksjs/stacks#1872 Q-2.
 */
async function sweepStaleReservations(): Promise<number> {
  const ttlSec = getReservationTtlSec()
  const now = Math.floor(Date.now() / 1000)
  const cutoff = now - ttlSec

  try {
    const { db } = await import('@stacksjs/database/runtime')
    /** Free one row, if it still is as it was read. Two sweeps never both free it. */
    const release = async (row: { id: unknown, queue?: unknown, payload: unknown, reserved_at: unknown }): Promise<number> => {
      const released = updatedRowCount(await db.updateTable('jobs').set({ reserved_at: null, available_at: now })
        .where('id', '=', row.id as number).where('reserved_at', '=', row.reserved_at as number)
        .where('payload', '=', row.payload as string).executeTakeFirst())

      if (released > 0) {
        await raiseQueueEvent('job:stalled', {
          jobId: String(row.id),
          queueName: String(row.queue ?? 'default'),
          jobName: readRawEnvelope(row.payload)?.jobName,
        })
      }

      return released
    }
    // Jobs on the default TTL: one indexed look. A job with its own lease
    // carries `_queueLeaseSec` on its row and is judged by that below instead,
    // so a two-hour lease is not cut short by a one-hour default and a
    // one-minute lease is not left waiting an hour. A payload that merely
    // contains the marker text is only routed to the per-row check, which
    // reads the real field, so the filter can never release a job early.
    const overdue = await db.selectFrom('jobs').select(['id', 'queue', 'payload', 'reserved_at'])
      .where('reserved_at', '<=', cutoff)
      .where('payload', 'not like', '%"_queueLeaseSec":%')
      .execute()
    let requeued = 0
    for (const row of overdue)
      requeued += await release(row)
    // Leased jobs past their own TTL, and positively dead local owners, which
    // need no TTL wait. Reserved rows number at most the workers' combined
    // concurrency; walk bounded pages anyway so foreign/live owners cannot
    // starve a later abandoned reservation.
    const reserved = await db.selectFrom('jobs').select(['id', 'queue', 'payload', 'reserved_at'])
      .whereNotNull('reserved_at').where('id', '>', reservationScanAfter)
      .orderBy('id', 'asc').limit(128).execute()
    reservationScanAfter = reserved.length === 128 ? Number(reserved.at(-1)!.id) : 0

    for (const row of reserved) {
      let envelope: { _queueProcessOwner?: unknown }
      try { envelope = JSON.parse(String(row.payload)) }
      catch { continue }
      const leaseSec = readJobLeaseSec(envelope)
      const expired = Number(row.reserved_at) <= now - (leaseSec ?? ttlSec)
      if (!expired && processLeaseOwnerStatus(envelope._queueProcessOwner) !== 'dead') continue

      requeued += await release(row)
    }

    if (requeued > 0) {
      log.warn(
        `[queue] Requeued ${requeued} job(s) after their owner exited or they went a full lease without a heartbeat `
        + `(${ttlSec}s unless the job sets its own). Set STACKS_QUEUE_RESERVATION_TTL_SEC, or a job's \`lease\`, to tune.`,
      )
    }

    return requeued
  }
  catch (error) {
    log.error('[queue] Reservation sweep failed', { reason: error instanceof Error ? error.message : String(error) })
    return 0
  }
}

/**
 * Determine whether an error from a job handler should be retried.
 *
 * "Non-retryable" means: re-running the same job with the same payload will
 * fail the same way every time. That's the case for client-shape errors
 * (validation failures, 4xx HttpErrors, malformed input) — retrying just
 * thrashes the queue. We DO retry on 5xx, network blips, and unknown errors.
 */
function isNonRetryableError(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false
  if (e instanceof JobPermanentFailError || (e as { nonRetryable?: unknown }).nonRetryable === true)
    return true

  const status = (e as { status?: unknown; statusCode?: unknown }).status
    ?? (e as { statusCode?: unknown }).statusCode
  // 408 Request Timeout, 425 Too Early, and 429 Too Many Requests are transient
  // and must retry with backoff rather than permanently failing on attempt 1.
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 425 && status !== 429) return true
  // Heuristic: validation failures from @stacksjs/validation throw HttpError(422).
  // We catch it via the status check above; the name fallback covers cases
  // where the error was wrapped or rethrown without preserving the prototype.
  const name = (e as { name?: unknown }).name
  if (typeof name === 'string' && (name === 'ValidationError' || name === 'ModelNotFoundError')) return true

  return false
}

/** The longest visibility timeout SQS accepts, in seconds. */
const SQS_MAX_VISIBILITY_SECONDS = 43_200

/**
 * Get the queue driver from environment
 */
function getQueueDriver(): string {
  return resolveQueueDriver(workerConnection)
}

/** The worker `worker:started` was raised for, until `worker:stopped` is. */
let announcedWorker: { workerId: string, queueName?: string } | undefined

async function announceWorkerStopped(): Promise<void> {
  const worker = announcedWorker
  announcedWorker = undefined
  if (worker)
    await raiseQueueEvent('worker:stopped', worker)
}

async function monitorWorker(id: string): Promise<() => Promise<void>> {
  const { getWorkerTracker, getGlobalMetrics } = await import('./events')
  let writing: Promise<void> | undefined
  let warned = false
  const persist = () => {
    if (writing) return writing

    const worker = getWorkerTracker().getAll().find(worker => worker.id === id)
    if (!worker) return Promise.resolve()

    const metrics = getGlobalMetrics().getMetrics()
    writing = persistWorkerSnapshot({ worker: { ...worker }, heartbeatAt: Date.now(), activeJobs: getActiveJobCount(),
      ...(process.env.STACKS_SUPERVISOR_WORKER_ID ? { supervisorWorkerId: process.env.STACKS_SUPERVISOR_WORKER_ID } : {}),
      memoryMb: processMemoryMb(),
      metrics: { completed: worker.processedCount, failed: worker.failedCount, throughputPerMinute: metrics.throughputPerMinute, averageDuration: metrics.averageDuration } })
      .catch((error) => {
        if (warned) return

        warned = true
        log.warn(`Queue worker telemetry unavailable. Run migrations for QueueWorker: ${error instanceof Error ? error.message : String(error)}`)
      }).finally(() => { writing = undefined })
    return writing
  }
  void pruneWorkerSnapshots().catch(() => {})
  void persist()
  const timer = setInterval(() => { void persist() }, 10_000)
  timer.unref()
  return async () => {
    clearInterval(timer)
    await writing
    await persist()
  }
}

/**
 * Start the queue processor (worker)
 * This is the main function called by `buddy queue:work`
 */
export async function startProcessor(
  queueName?: string,
  options: {
    concurrency?: number
    restartOptions?: QueueRestartOptions
    exitOnRestart?: boolean
    pollIntervalMs?: number
    /** The connection to take jobs from: database, redis, sqs or memory. Defaults to the app's. */
    connection?: string
  } & WorkerLimits = {},
): Promise<Result<undefined, Error>> {
  let stopMonitor: (() => Promise<void>) | undefined
  let monitoredId: string | undefined

  try {
    log.info('Starting queue processor...')

    installWorkerCrashHandlers()

    workerRunning = true
    workerStartedAtMs = Date.now()
    workerRestartDetected = false
    activeRestartOptions = options.restartOptions
    workerId = `worker-${process.pid}-${workerStartedAtMs}`
    workerLimits = { maxJobs: options.maxJobs, maxMemoryMb: options.maxMemoryMb, maxTimeSeconds: options.maxTimeSeconds, stopWhenEmpty: options.stopWhenEmpty }
    workerJobsStarted = 0
    const concurrency = options.concurrency || 1
    workerConnection = options.connection
    const queueDriver = getQueueDriver()

    const { getWorkerTracker, getGlobalMetrics } = await import('./events')
    getGlobalMetrics() // ensure metrics are listening
    getWorkerTracker().register(workerId, queueName || '*')
    monitoredId = workerId
    stopMonitor = await monitorWorker(monitoredId)
    announcedWorker = { workerId, queueName }
    await raiseQueueEvent('worker:started', announcedWorker)

    if (queueDriver === 'redis') {
      log.info('Using Redis queue driver (bun-queue)')
      const named = namedWorkerQueues(queueName)
      const redisQueues = named.length > 0 ? named : ['default']
      await Promise.all(redisQueues.map(q => processJobsFromRedis(q, concurrency, options.pollIntervalMs)))
      return ok(undefined)
    }

    if (queueDriver === 'memory') {
      log.info('Using Memory queue driver')
      const named = namedWorkerQueues(queueName)
      const queues = named.length > 0 ? named : ['default']
      await processJobsFromMemory(queues, concurrency, options.pollIntervalMs)
      return ok(undefined)
    }

    if (queueDriver === 'sqs') {
      log.info('Using SQS queue driver')
      const named = namedWorkerQueues(queueName)
      const queues = named.length > 0 ? named : ['default']
      await processJobsFromSqs(queues, concurrency, options.pollIntervalMs)
      return ok(undefined)
    }

    // Database driver (default)
    const named = namedWorkerQueues(queueName)
    let queues: string[]

    if (named.length > 0) {
      queues = named
    }
    else {
      queues = await getAllQueues()

      if (queues.length === 0) {
        queues = ['default']
      }
    }

    log.info(`Processing queues: ${queues.join(', ')}`)
    await processJobsFromDatabase(queues, concurrency, { followNewQueues: named.length === 0 }, options.pollIntervalMs)

    return ok(undefined)
  }
  catch (error) {
    workerRunning = false
    return err(error as Error)
  }
  finally {
    const { getWorkerTracker } = await import('./events')
    if (monitoredId) getWorkerTracker().unregister(monitoredId)
    await stopMonitor?.()
    await announceWorkerStopped()
    activeRestartOptions = undefined

    if (workerRestartDetected && options.exitOnRestart) {
      process.exit(0)
    }
  }
}

/**
 * Get all unique queue names from the jobs table
 */
async function getAllQueues(): Promise<string[]> {
  try {
    const { db } = await import('@stacksjs/database/runtime')
    // Typed equivalent of `SELECT DISTINCT queue FROM jobs`
    // (stacksjs/stacks#1872 Q-14). Pre-fix this went through a
    // `rawQuery` cast to escape the simplified `Db` surface — works
    // at runtime but bypasses every type check, so a `jobs` schema
    // rename would silently break here. The Kysely builder handles
    // DISTINCT directly and stays typed end-to-end.
    const rows = await db
      .selectFrom('jobs')
      .select('queue')
      .distinct()
      .execute() as Array<{ queue: string | null }>
    const queues = rows.map(r => r.queue).filter((q): q is string => Boolean(q))
    return queues.length > 0 ? queues : ['default']
  }
  catch {
    return ['default']
  }
}

/**
 * The queues a worker was told to take, in priority order, or none.
 *
 * `--queue=high,default` is a list. It was taken as one queue literally named
 * "high,default", which never holds a job. A worker given a list keeps to it;
 * one given nothing follows every queue, picking up new ones as they appear.
 */
export function namedWorkerQueues(queueName?: string | boolean | null): string[] {
  if (typeof queueName !== 'string')
    return []

  return [...new Set(queueName.split(',').map(name => name.trim()).filter(Boolean))]
}

/**
 * Process jobs from the database (jobs table)
 * This is the main processing loop for database-backed queues
 */
async function processJobsFromDatabase(initialQueues: string[], concurrency: number, options: { followNewQueues: boolean } = { followNewQueues: true }, pollIntervalMs = 1000): Promise<void> {
  log.info(`Listening for jobs...`)

  let queues = initialQueues
  let lastQueueRefresh = Date.now()
  const queueRefreshInterval = 10000 // Refresh queue list every 10 seconds
  let lastSweep = Date.now()
  const sweepIntervalMs = getSweepIntervalMs()

  const slots = new JobSlots(concurrency, error => log.error('[queue] Unexpected error processing a job:', error), remainingWorkerJobs)
  const isPaused = createPauseCheck()
  let nextQueue = 0

  // Run an initial sweep before the polling loop starts. Without this
  // the first sweep is one full interval away — long enough for a
  // restarted worker to leave a previous crash's reservations idle.
  await sweepStaleReservations()

  while (workerRunning) {
    try {
      if (await checkRestartSignal()) break

      let processedJobs = false
      // Periodically refresh the list of queues to pick up new ones - only for
      // a worker that was not told which queues to take. A worker started with
      // `--queue=emails` used to adopt every queue in the table on its first
      // refresh, ten seconds in, and start running jobs meant for other workers.
      const now = Date.now()

      if (options.followNewQueues && now - lastQueueRefresh > queueRefreshInterval) {
        try {
          const refreshedQueues = await getAllQueues()

          if (refreshedQueues.length > 0) {
            queues = refreshedQueues
          }
        }
        catch {
          // Ignore queue refresh errors
        }

        lastQueueRefresh = now
      }

      // Reservation sweep — requeue jobs whose reserved_at exceeds
      // the TTL (stacksjs/stacks#1872 Q-2). Cheap UPDATE, so we run
      // it in-line with the poll loop rather than spawning a separate
      // timer that would need its own lifecycle management.
      if (now - lastSweep > sweepIntervalMs) {
        await sweepStaleReservations()
        lastSweep = now
      }

      for (const { queue: queueName, next } of rotate(queues, nextQueue)) {
        if (!workerRunning || slots.free === 0) break
        // Circuit-breaker gate (stacksjs/stacks#1885). When a queue
        // is paused (auto-trip or manual `queue:pause`), skip its
        // job claim entirely until the cooldown expires. The breaker
        // itself auto-clears once `resume_at` has passed.
        if (await isPaused(queueName)) continue

        // The circuit-breaker read may have yielded to shutdown. Do not begin
        // a fresh claim after the drain has already inspected its pending work.
        if (!workerRunning) break

        const started = await trackInFlight(startDatabaseJobs(queueName, slots), inFlightDatabaseBatches)

        if (started) {
          processedJobs = true
          nextQueue = next
        }
      }

      // Poll only when no queue had runnable work. A queue that did yields to
      // the others, and a slot is refilled as soon as its job finishes.
      if (!processedJobs && await stopsNow(slots.busy, async () => {
        // The last job may have started a queue this worker has not seen yet.
        if (options.followNewQueues) queues = await getAllQueues()
        return databaseJobsLeft(queues)
      })) break

      if (workerRunning && !processedJobs) await slots.idle(pollIntervalMs)
    }
    catch {
      // Should never reach here, but keep the loop running
      await sleep(3000)
    }
  }

  await slots.drain()
}

/** Whether any of `queues` holds a job that is due, or one waiting for its next try. */
async function databaseJobsLeft(queues: string[]): Promise<boolean> {
  const { db } = await import('@stacksjs/database/runtime')
  const now = Math.floor(Date.now() / 1000)

  for (const queueName of queues) {
    const waiting = () => db.selectFrom('jobs').where('queue', '=', queueName).whereNull('reserved_at')
    if (await waiting().where('available_at', '<=', now).select('id').limit(1).executeTakeFirst())
      return true
    if (await waiting().where('attempts', '>', 0).select('id').limit(1).executeTakeFirst())
      return true
  }

  return false
}

interface RawJobEnvelope extends Record<string, unknown> {
  jobName?: string
  payload?: unknown
  traceId?: string
  _queueReleases?: number
  _queueAttemptsMade?: number
  _retriedFromFailed?: boolean
  options?: BackoffSettings & {
    tries?: number
    queue?: string
    [key: string]: unknown
  }
}

/** Claim a job for every free slot and start it. Returns whether any was claimed. */
async function startDatabaseJobs(queueName: string, slots: JobSlots): Promise<boolean> {
  let jobs: DatabaseJobRow[] = []

  try {
    jobs = await fetchPendingJobs(queueName, slots.free)
  }
  catch (error) {
    // Reported, not swallowed. This `catch` used to be bare, and it hid a
    // worker that could not reserve anything at all: `whereNull` did not
    // exist on the update builder, so every claim threw a TypeError in
    // here and the loop carried on printing "Listening for jobs..." once a
    // second with no error anywhere. A transient database failure and a
    // reserve that can never work looked identical for months.
    //
    // Rate-limited to once a minute per queue, because the alternative to
    // silence is a log line every second, and a log nobody can read is the
    // same as no log.
    const now = Date.now()
    const last = reserveErrorLoggedAt.get(queueName) ?? 0

    if (now - last > 60_000) {
      recordReserveErrorLogged(queueName, now)
      log.error(`[queue] Could not reserve jobs on "${queueName}" - retrying each cycle:`, error)
    }

    await raiseQueueError(queueName, error)
    return false
  }

  // Every reserved job starts at once (stacksjs/stacks#1984): one left waiting
  // would hold a reservation, and a used attempt, without running.
  for (const job of jobs) {
    slots.start(async () => {
      log.info(`Processing job ${job.id} from queue "${queueName}"`)
      await trackInFlight(processJob(job))
    })
  }

  return jobs.length > 0
}

/**
 * Claim pending jobs from the database
 */
async function fetchPendingJobs(queueName: string, limit: number): Promise<DatabaseJobRow[]> {
  return claimPendingJobs({ queue: queueName, limit, stampPayload: claimPayload, write: runQueueWrite, isRunning: () => workerRunning })
}

/** The lease of the job running in this async context, for `heartbeat()`. */
const runningLease = new AsyncLocalStorage<{ heartbeat: () => Promise<void> }>()

/**
 * Renew the running job's lease now (stacksjs/stacks#3572). The worker already
 * renews it on a timer while the handler runs; a handler that blocks the event
 * loop in a long native call should call this between phases, since a blocked
 * loop runs no timers. Outside a job it does nothing.
 */
export async function heartbeat(): Promise<void> {
  await runningLease.getStore()?.heartbeat()
}

/**
 * Keep a running job's reservation alive (stacksjs/stacks#3572).
 *
 * The sweep returns a job to the queue when its `reserved_at` is older than
 * the reservation TTL. That used to be the claim time, so a job that ran
 * longer than the TTL on a live worker was handed to a second worker and ran
 * twice. Now `reserved_at` is the last heartbeat: renewed every third of the
 * TTL while the handler is alive, fenced on the previous value so a worker
 * that already lost the job cannot take it back. A killed worker stops
 * renewing, and the sweep recovers its job within one TTL of the last beat.
 * The job's unique lock, if it has one, is renewed with it. `ttlSec` is the
 * job's own lease when it has one, else the reservation TTL.
 */
function startJobLease(job: { id: number, reserved_at: number | null }, uniqueClaim: UniqueLockClaim | undefined, ttlSec: number): { heartbeat: () => Promise<void>, stop: () => Promise<void>, isLost: () => boolean } {
  let lost = false
  let stopped = false
  let inFlight: Promise<void> | null = null

  const runBeat = async (): Promise<void> => {
    if (lost || stopped)
      return

    const now = Math.floor(Date.now() / 1000)
    const previous = job.reserved_at

    try {
      // On MySQL, UPDATE ... SET reserved_at = previous returns affectedRows = 0 when
      // the value is unchanged within the same second. Verify ownership instead of
      // falsely marking the lease lost.
      if (previous != null && now <= previous) {
        const stillOwned = await runQueueWrite(async (runner) => {
          const row = await runner
            .selectFrom('jobs')
            .select(['reserved_at'])
            .where('id', '=', job.id)
            .executeTakeFirst() as { reserved_at?: number | string | null } | undefined
          return row != null && Number(row.reserved_at) === previous
        })
        if (stillOwned) {
          if (uniqueClaim?.until === 'processed')
            await renewUniqueLock(uniqueClaim)
          return
        }

        lost = true
        log.warn(`[queue] Job ${job.id} lost its reservation while running (another worker reclaimed it after a missed heartbeat).`)
        return
      }

      const renewed = await runQueueWrite(async (runner) => {
        let query = runner.updateTable('jobs').set({ reserved_at: now }).where('id', '=', job.id)
        if (previous != null)
          query = query.where('reserved_at', '=', previous)
        return updatedRowCount(await query.executeTakeFirst())
      })

      if (renewed > 0) {
        job.reserved_at = now
        if (uniqueClaim?.until === 'processed')
          await renewUniqueLock(uniqueClaim)
      }
      else {
        // Double-check ownership in case a driver reported 0 affected rows despite matching.
        const stillOwned = previous != null && await runQueueWrite(async (runner) => {
          const row = await runner
            .selectFrom('jobs')
            .select(['reserved_at'])
            .where('id', '=', job.id)
            .executeTakeFirst() as { reserved_at?: number | string | null } | undefined
          return row != null && (Number(row.reserved_at) === now || Number(row.reserved_at) === previous)
        })
        if (stillOwned) {
          job.reserved_at = now
          if (uniqueClaim?.until === 'processed')
            await renewUniqueLock(uniqueClaim)
        }
        else {
          lost = true
          log.warn(`[queue] Job ${job.id} lost its reservation while running (another worker reclaimed it after a missed heartbeat).`)
        }
      }
    }
    catch (error) {
      log.warn(`[queue] Heartbeat for job ${job.id} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const beat = (): Promise<void> => {
    if (stopped || lost)
      return inFlight ?? Promise.resolve()

    const next = (inFlight ?? Promise.resolve()).then(runBeat)
    inFlight = next.finally(() => {
      if (inFlight === next) inFlight = null
    })
    return next
  }

  const timer = setInterval(() => { void beat() }, Math.max(1, Math.floor(ttlSec / 3)) * 1000)
  if (typeof timer === 'object' && timer && 'unref' in timer)
    (timer as { unref: () => void }).unref()
  return {
    heartbeat: beat,
    isLost: () => lost,
    stop: async () => {
      stopped = true
      clearInterval(timer)
      if (inFlight)
        await inFlight.catch(() => {})
    },
  }
}

/**
 * Process a single job from the database
 */
// eslint-disable-next-line pickier/no-unused-vars
async function processJob(job: DatabaseJobRow): Promise<void> {
  const jobId = job.id
  const queueName = job.queue || 'default'
  activeJobCount++
  const startTime = Date.now()

  const { emitQueueEvent, getWorkerTracker } = await import('./events')
  const tracker = getWorkerTracker()
  tracker.markActive(workerId)

  // Parse job.payload once per job instead of re-parsing 4-5 times across batch, lease, exec, and failure paths.
  let parsedEnvelopeObj: RawJobEnvelope | undefined
  let parsedJobName: string | undefined
  let uniqueClaim: UniqueLockClaim | undefined

  try {
    parsedEnvelopeObj = JSON.parse(job.payload || '{}') as RawJobEnvelope
    parsedJobName = parsedEnvelopeObj?.jobName
    uniqueClaim = claimFromEnvelope(parsedEnvelopeObj)
  }
  catch {
    // Malformed payload — will be caught during execution
  }
  // `until: 'processing'`: the lock only kept a second copy from queuing.
  if (uniqueClaim?.until === 'processing')
    await releaseUniqueLock(uniqueClaim.key, uniqueClaim.owner).catch(error => log.warn(`[queue] Could not release the unique lock ${uniqueClaim!.key}: ${String(error)}`))
  const releaseProcessedLock = async (): Promise<void> => {
    if (uniqueClaim?.until === 'processed')
      await releaseUniqueLock(uniqueClaim.key, uniqueClaim.owner).catch(error => log.warn(`[queue] Could not release the unique lock ${uniqueClaim!.key}: ${String(error)}`))
  }
  // Check if this job belongs to a cancelled batch
  try {
    const batchId = batchMembershipId(parsedEnvelopeObj?.payload)

    if (batchId) {
      const { isBatchCancelled } = await import('./batch')

      if (await isBatchCancelled(batchId)) {
        log.info(`[Queue] Skipping job ${jobId} - batch ${batchId} has been cancelled`)
        const deleted = await deleteJob(jobId, job.reserved_at)
        if (deleted > 0)
          await releaseProcessedLock()
        activeJobCount--
        tracker.markIdle(workerId)
        return
      }
    }
  }
  catch {
    // Continue processing if batch check fails
  }

  // Not before: a job skipped with its batch is never processed, and nothing
  // would follow this event.
  await emitQueueEvent('job:processing', {
    jobId: String(jobId),
    queueName,
    jobName: parsedJobName,
  })

  // Claims that only held the job back (rate limit, overlap) used none of its tries.
  const releases = Math.max(0, Number(parsedEnvelopeObj?._queueReleases) || 0)

  let jobError: Error | null = null
  let completedEnvelope: JobEnvelope | undefined

  // Execute the job, enforcing the per-job timeout if declared.
  // The previous code accepted `timeout` on dispatch (`Job.timeout(s)`),
  // stored it in the payload, and then never used it — a runaway
  // handler held the worker forever. (stacksjs/stacks#1872 Q-5.)
  // The job's own `tries`/`backoff`/`timeout`, for whatever the dispatch left
  // unsaid (see `jobDefaults`).
  const declared = parsedJobName ? await (await import('./job')).jobDefaults(parsedJobName) : {}

  const stampedLeaseSec = parsedEnvelopeObj ? readJobLeaseSec(parsedEnvelopeObj) : undefined
  const lease = startJobLease(job, uniqueClaim, stampedLeaseSec ?? declared.lease?.ttlSeconds ?? getReservationTtlSec())

  try {
    const payload = parsedEnvelopeObj ?? JSON.parse(job.payload || '{}')
    const timeoutSec = readJobTimeoutSec(payload) ?? declared.timeout
    const maxTries = payload.options?.tries || declared.tries || 1
    // Every way a job ends takes its row off the queue or gives it another try
    // on purpose, so one that comes back with none left was cut off mid-run.
    // Without this check it ran, and killed its worker, forever.
    const priorAttempts = Number(job.attempts || 0) - releases
    if (priorAttempts >= Number(maxTries) + MAX_CRASH_RECOVERIES)
      throw new JobAttemptsExhaustedError(parsedJobName || `Job ${jobId}`, priorAttempts)

    const run = () => runningLease.run(lease, () => executeJobPayload(payload, {
      attempt: (job.attempts || 0) + 1,
      maxTries,
      queue: queueName,
    }))

    if (timeoutSec === undefined) {
      completedEnvelope = await run()
    }
    else {
      completedEnvelope = await raceWithTimeout(
        run(),
        timeoutSec * 1000,
        `Job ${jobId} exceeded ${timeoutSec}s timeout`,
      )
    }
  }
  catch (e) {
    jobError = e instanceof Error ? e : new Error(String(e))
  }
  finally {
    await lease.stop()
  }

  // ThrottlesExceptions turns what the handler threw into a release. That is a
  // delay, not a pardon: say what went wrong, and fail the job once it has used
  // its tries.
  if (jobError instanceof JobReleasedError && jobError.cause !== undefined) {
    log.warn(`[Queue] Job ${jobId} threw and was released by its middleware:`, jobError.cause)
    if (Number(job.attempts || 0) - releases + 1 >= (parsedEnvelopeObj?.options?.tries || declared.tries || 1))
      jobError = toError(jobError.cause)
  }

  // Handle middleware-requested release (WithoutOverlapping / RateLimited / ThrottlesExceptions)
  if (jobError instanceof JobReleasedError) {
    log.info(`[Queue] Job ${jobId} released by middleware for ${jobError.delaySeconds}s`)

    try {
      await holdUniqueLock(uniqueClaim, jobError.delaySeconds)
      await releaseJob(jobId, jobError.delaySeconds, job.reserved_at, jobError.handlerRan || !parsedEnvelopeObj
        ? undefined
        : JSON.stringify({ ...parsedEnvelopeObj, _queueReleases: releases + 1 }))
    }
    catch (error) {
      log.error(`[Queue] Failed to release job ${jobId}`, { reason: error instanceof Error ? error.message : String(error) })
    }

    await recordJobObservability({
      name: parsedJobName || `job:${jobId}`,
      queue: queueName,
      connection: 'database',
      status: 'released',
      durationMs: Date.now() - startTime,
      attempts: (job.attempts || 0) + 1,
      startedAt: startTime,
    })
    activeJobCount--
    tracker.markIdle(workerId)
    return
  }

  // Handle success or failure
  if (!jobError) {
    // Success - delete the job (fenced on our reservation timestamp)
    try {
      const durationMs = Date.now() - startTime
      const deleted = await deleteJob(jobId, job.reserved_at)

      if (deleted === 0) {
        log.warn(`[Queue] Job ${jobId} finished after losing its reservation; skipping lock release and batch completion accounting`)
      }
      else {
        await releaseProcessedLock()
        log.info(`[Queue] Job ${jobId} completed`)
        tracker.recordCompletion(workerId)
        // Feed the circuit breaker so successful jobs offset failures
        // in the rolling-window failure rate (stacksjs/stacks#1885).
        await recordCircuitOutcome(queueName, true)
        await emitQueueEvent('job:completed', {
          jobId: String(jobId),
          queueName,
          jobName: parsedJobName,
          duration: durationMs,
        })
        await recordJobObservability({
          name: completedEnvelope?.jobName || parsedJobName || `job:${jobId}`,
          queue: queueName,
          connection: 'database',
          status: 'ok',
          durationMs,
          attempts: (job.attempts || 0) + 1,
          payload: completedEnvelope?.payload,
          startedAt: startTime,
        })

        // Track batch completion if this job belongs to a batch
        try {
          const batchId = batchMembershipId(completedEnvelope?.payload ?? parsedEnvelopeObj?.payload)

          if (batchId) {
            const { recordBatchJobCompletion } = await import('./batch')
            await recordBatchJobCompletion(batchId)
          }
        }
        catch (batchErr) {
          log.warn(`[Queue] Batch completion tracking failed for job ${jobId}:`, batchErr)
        }

        // Advance native job chain if this job is part of one
        if (completedEnvelope?.chain) {
          try {
            await advanceJobChain(completedEnvelope)
          }
          catch (chainErr) {
            log.warn(`[Queue] Job chain advancement failed after job ${jobId}:`, chainErr)
          }
        }
      }
    }
    catch (error) {
      log.error(`[Queue] Failed to delete completed job ${jobId}`, { reason: error instanceof Error ? error.message : String(error) })
    }
  }
  else {
    // Failure - retry or move to failed_jobs
    const errorMessage = jobError.message
    log.info(`[Queue] Job ${jobId} failed: ${errorMessage}`)

    tracker.recordFailure(workerId)
    const failureDurationMs = Date.now() - startTime
    await emitQueueEvent('job:failed', {
      jobId: String(jobId),
      queueName,
      jobName: parsedJobName,
      error: jobError,
      duration: failureDurationMs,
      attemptsMade: Number(job.attempts || 0) + 1 - releases,
    })
    await recordJobObservability({
      name: parsedJobName || `job:${jobId}`,
      queue: queueName,
      connection: 'database',
      status: 'failed',
      durationMs: failureDurationMs,
      attempts: (job.attempts || 0) + 1,
      error: jobError,
      startedAt: startTime,
    })

    // Get max attempts from job payload options, default to 1 (no retries)
    const parsedPayload: RawJobEnvelope = parsedEnvelopeObj ?? {}
    const maxAttempts = parsedPayload.options?.tries || declared.tries || 1
    const currentAttempts = Number(job.attempts || 0) + 1 - releases
    const nonRetryable = isNonRetryableError(jobError)

    if (nonRetryable || currentAttempts >= maxAttempts) {
      // Fence terminal failure accounting on reservation ownership so a worker
      // that lost its lease cannot persist duplicate failed_jobs rows, release
      // another worker's unique lock, poison the queue, or abort live batches/chains.
      const leaseOwned = !lease.isLost() && (
        job.reserved_at == null || await verifyJobOwnership(jobId, job.reserved_at)
      )

      if (!leaseOwned) {
        log.warn(`[Queue] Job ${jobId} failed after losing its reservation; skipping failed_jobs persistence, lock release, and batch/chain accounting`)
      }
      else {
        // Move to failed jobs
        if (nonRetryable)
          log.info(`[Queue] Job ${jobId} failed with non-retryable error - skipping remaining retries`)
        else
          log.info(`[Queue] Job ${jobId} exceeded max attempts (${currentAttempts}/${maxAttempts})`)
        reportFailedJob(jobError, {
          job: parsedJobName,
          jobId,
          queue: queueName,
          connection: 'database',
          attempts: currentAttempts,
          maxAttempts,
          traceId: parsedEnvelopeObj?.traceId,
        })
        // Only delete the job from `jobs` once it is durably recorded somewhere.
        // Previously `deleteJob` ran unconditionally even when the failed_jobs
        // insert failed (missing table, lock, disk) — the exhausted job was then
        // gone from `jobs`, absent from `failed_jobs`, and never dead-lettered:
        // silent, permanent payload loss. If we can't persist it, leave the row
        // in place so the reservation sweep re-picks it up (a slow retry beats
        // losing the data). (stacksjs/stacks#1957)
        //
        // A job re-queued from `failed_jobs` (marked `_retriedFromFailed` by
        // retryFailedJob) that exhausts its retries AGAIN dead-letters instead
        // of looping back into failed_jobs forever (stacksjs/stacks#1885/#1984).
        // If the DLQ table isn't migrated, moveToDeadLetter returns false and we
        // fall back to failed_jobs (today's behavior).
        let persisted = false

        if (parsedPayload?._retriedFromFailed === true) {
          try {
            const { moveToDeadLetter } = await import('./dead-letter')
            persisted = await moveToDeadLetter({
              queue: job.queue,
              payload: job.payload,
              exception: redactJobException(jobError),
            }, 'repeat-failure', 2)
            if (persisted)
              log.info(`[Queue] Job ${jobId} re-failed after retry - moved to dead_letter_jobs`)
          }
          catch {
            persisted = false
          }
        }

        if (!persisted) {
          log.info(`[Queue] Moving job ${jobId} to failed_jobs`)

          try {
            persisted = await moveToFailedJobs(job, jobError, {
              attempts: currentAttempts,
              maxAttempts,
              durationMs: Date.now() - startTime,
            })
          }
          catch {
            persisted = false
          }
        }

        let deleted = 0

        if (persisted) {
          try {
            deleted = await deleteJob(jobId, job.reserved_at)
          }
          catch (error) {
            log.error(`[Queue] Failed to delete failed job ${jobId}`, { reason: error instanceof Error ? error.message : String(error) })
          }
        }
        else {
          log.error(`[Queue] Job ${jobId} exhausted its retries but could NOT be persisted to failed_jobs - leaving it in the queue to avoid data loss (the reservation sweep will retry it). Check that the failed_jobs table exists and is writable.`)
        }

        // Only release the unique lock and run poison/circuit/batch/chain terminal
        // side-effects when this worker actually owned and deleted the queue row.
        if (persisted && deleted > 0) {
          await releaseProcessedLock()

          // Poison-message detection + circuit-breaker accounting
          // (stacksjs/stacks#1885). Both opt-in via their respective
          // tables; missing tables = silent no-op so existing deploys
          // aren't affected until they run the migration.
          try {
            const { recordFailureForPoison } = await import('./poison')
            const jobName = parsedPayload?.jobName ?? 'unknown'
            await recordFailureForPoison(jobName, parsedPayload?.payload)
          }
          catch {
            // Best-effort; failure-tracking is observability, not source-of-truth
          }

          await recordCircuitOutcome(queueName, false)

          // Track batch failure if this job belongs to a batch
          try {
            const batchId = batchMembershipId(parsedPayload.payload)

            if (batchId) {
              const { recordBatchJobFailure } = await import('./batch')
              await recordBatchJobFailure(batchId, String(jobId), jobError)
            }
          }
          catch (batchErr) {
            log.warn(`[Queue] Batch failure tracking failed for job ${jobId}:`, batchErr)
          }

          // Stop job chain and invoke catch handlers on permanent failure
          try {
            const parsed = parseEnvelope(parsedPayload)

            if (parsed.ok && parsed.envelope.chain) {
              await failJobChain(parsed.envelope.chain, jobError)
            }
          }
          catch (chainErr) {
            log.warn(`[Queue] Chain failure callback failed for job ${jobId}:`, chainErr)
          }
        }
        else if (persisted && deleted === 0) {
          log.warn(`[Queue] Job ${jobId} lost its reservation before deletion; skipping lock release and batch/chain failure accounting`)
        }
      }
    }
    else {
      // Release for retry with backoff
      const retryDelay = retryDelaySeconds(backoffSettings(parsedPayload.options, declared), currentAttempts, jobError)

      log.info(`[Queue] Job ${jobId} will be retried in ${retryDelay}s (attempt ${currentAttempts}/${maxAttempts})`)

      try {
        await holdUniqueLock(uniqueClaim, retryDelay)
        const released = await releaseJob(jobId, retryDelay, job.reserved_at)

        if (released > 0) {
          log.info(`[Queue] Job ${jobId} released for retry`)
          await raiseQueueEvent('job:retrying', {
            jobId: String(jobId),
            queueName,
            jobName: parsedJobName,
            error: jobError,
            attemptsMade: currentAttempts,
            delay: retryDelay,
          })
        }
      }
      catch (error) {
        log.error(`[Queue] Failed to release job ${jobId} for retry`, { reason: error instanceof Error ? error.message : String(error) })
      }
    }
  }

  activeJobCount--
  tracker.markIdle(workerId)
}

/**
 * Serialize queue row mutations on SQLite through the connection's transaction
 * queue. On a single shared SQLite connection, a bare `DELETE`/`UPDATE`/`INSERT`
 * issued concurrently with another coroutine's `BEGIN IMMEDIATE` transaction
 * (for example `recordCircuitSuccess`, `recordFailureForPoison`, or a sibling
 * job's own transaction) attaches to that open transaction and is silently
 * rolled back if the sibling rolls back — stranding a completed job in
 * `reserved_at` until the reservation sweep re-runs it.
 */
async function runQueueWrite<T>(fn: (runner: QueueWriteRunner) => Promise<T>): Promise<T> {
  const { db, getDatabaseDialect, sqliteWriteOptions } = await import('@stacksjs/database/runtime')
  if (getDatabaseDialect() === 'sqlite')
    return db.transaction(async tx => fn(tx as unknown as QueueWriteRunner), sqliteWriteOptions())

  return fn(db)
}

/**
 * Check whether this worker still owns the reservation on `jobId`.
 */
async function verifyJobOwnership(jobId: number, claimedAt: number): Promise<boolean> {
  try {
    return await runQueueWrite(async (runner) => {
      const row = await runner
        .selectFrom('jobs')
        .select(['reserved_at'])
        .where('id', '=', jobId)
        .executeTakeFirst() as { reserved_at?: number | string | null } | undefined
      return row != null && Number(row.reserved_at) === claimedAt
    })
  }
  catch {
    return false
  }
}

/**
 * Delete a job from the queue, fenced on the caller's reservation timestamp so
 * a stale worker that lost its lease cannot delete another worker's claim.
 */
async function deleteJob(jobId: number, claimedAt?: number | null): Promise<number> {
  return runQueueWrite(async (runner) => {
    let query = runner.deleteFrom('jobs').where('id', '=', jobId)
    if (claimedAt != null)
      query = query.where('reserved_at', '=', claimedAt)
    return updatedRowCount(await query.executeTakeFirst())
  })
}

/**
 * Release a job for retry, fenced on the caller's reservation timestamp.
 * Answers how many rows that was: 0 when the job is another worker's by now.
 */
async function releaseJob(jobId: number, delaySeconds: number = 30, claimedAt?: number | null, payload?: string): Promise<number> {
  const retryAt = Math.floor(Date.now() / 1000) + delaySeconds
  log.debug(`Releasing job ${jobId} for retry at ${retryAt}`)

  try {
    const released = await runQueueWrite(async (runner) => {
      let query = runner
        .updateTable('jobs')
        .set({ reserved_at: null, available_at: retryAt, ...(payload === undefined ? {} : { payload }) })
        .where('id', '=', jobId)
      if (claimedAt != null)
        query = query.where('reserved_at', '=', claimedAt)
      return updatedRowCount(await query.executeTakeFirst())
    })
    log.debug(`Job ${jobId} released successfully`)
    return released
  }
  catch {
    log.error(`Failed to release job ${jobId}`)
    return 0
  }
}

/**
 * Move a job to the failed_jobs table
 */
/**
 * Persist an exhausted job to `failed_jobs`. Returns `true` only when the row
 * was durably written — the caller uses that to decide whether it's safe to
 * delete the job from `jobs`. Returning `false` (instead of swallowing the
 * error) is what keeps a persistence failure from silently destroying the
 * payload (stacksjs/stacks#1957).
 */
interface FailedJobMetrics {
  attempts: number
  maxAttempts: number
  durationMs: number
}

interface FailedJobReport {
  job?: string
  jobId: string | number
  queue: string
  connection: string
  attempts: number
  maxAttempts: number
  /** The dispatcher's trace id, carried in the envelope, so the report joins the request that queued the job. */
  traceId?: string
}

/**
 * Send a job that has failed for good to the error reporters (BugHQ and any
 * other registered reporter) through the logging `report()` chokepoint, the
 * way the router reports a failed request. Retried attempts are not reported:
 * only the failure nobody will retry needs a person (stacksjs/stacks#3656).
 *
 * A job has no client to blame, so an `HttpError` it throws is reported
 * whatever its status.
 */
function reportFailedJob(error: Error, failure: FailedJobReport): void {
  const name = failure.job || `job ${failure.jobId}`
  report(error, {
    label: `[Queue] ${name} failed`,
    reportClientErrors: true,
    context: {
      job: name,
      jobId: String(failure.jobId),
      queue: failure.queue,
      connection: failure.connection,
      attempts: failure.attempts,
      maxAttempts: failure.maxAttempts,
      ...(failure.traceId ? { trace_id: failure.traceId } : {}),
    },
  })
}

/**
 * Redact inline secrets (Bearer tokens, DSN credentials, API keys, PEM blocks,
 * sensitive query params) before persisting an exception stack/message into
 * `failed_jobs` or `dead_letter_jobs`.
 */
export function redactJobException(error: Error): string {
  const raw = error.stack || error.message || String(error)
  return isScrubbingEnabled() ? scrubValue(raw) : raw
}

export async function moveToFailedJobs(
  job: Pick<DatabaseJobRow, 'queue' | 'payload'> & { connection?: string },
  error: Error,
  metrics: FailedJobMetrics,
): Promise<boolean> {
  try {
    const failedAt = new Date().toISOString().slice(0, 19).replace('T', ' ')
    const uuid = crypto.randomUUID()
    const exception = redactJobException(error)

    return await runQueueWrite(async (runner) => {
      await runner
        .insertInto('failed_jobs')
        .values({
          uuid,
          connection: job.connection ?? 'database',
          queue: job.queue,
          payload: job.payload,
          exception,
          attempts: metrics.attempts,
          max_attempts: metrics.maxAttempts,
          duration_ms: metrics.durationMs,
          failed_at: failedAt,
        })
        .execute()
      return true
    })
  }
  catch (insertError) {
    log.error('Failed to log failed job:', insertError)
    return false
  }
}

/**
 * Record a job that Redis or SQS has given up on, where `queue:failed` and
 * `queue:retry` look for it. One that had already been retried from there goes
 * to the dead-letter table instead, as it does on the database connection.
 */
async function recordExhaustedJob(
  job: { connection: 'redis' | 'sqs', queue: string, payload: string },
  error: Error,
  metrics: FailedJobMetrics,
): Promise<boolean> {
  let retried = false
  try { retried = JSON.parse(job.payload)?._retriedFromFailed === true }
  catch { /* recorded as it is */ }

  if (retried) {
    try {
      const { moveToDeadLetter } = await import('./dead-letter')
      if (await moveToDeadLetter({ ...job, exception: redactJobException(error) }, 'repeat-failure', 2))
        return true
    }
    catch (cause) {
      log.warn('[queue] Could not write to dead_letter_jobs, using failed_jobs:', cause)
    }
  }

  return moveToFailedJobs(job, error, metrics)
}

/**
 * Pull the per-job timeout (in seconds) out of the queued payload.
 * Returns undefined when not set — callers branch on that to skip the
 * timeout race for the common no-timeout case.
 *
 * Looks at `payload.options.timeout` (the shape `Job.dispatch()` writes
 * via `dispatchToDatabase()`); silently tolerates malformed input
 * because the worker should never crash on a missing field — the next
 * `executeJobPayload` will surface the real error.
 */
function readJobTimeoutSec(payload: unknown): number | undefined {
  if (!payload || typeof payload !== 'object') return undefined

  const opts = (payload as { options?: { timeout?: unknown } }).options
  const t = opts?.timeout
  if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0) return undefined

  return t
}

/**
 * Race `task` against a setTimeout. If the timer wins, throw an Error
 * with the supplied message so the standard retry-or-fail-jobs machinery
 * treats it like any other handler failure. (stacksjs/stacks#1872 Q-5.)
 *
 * NOTE: there is no way to cancel an in-flight Promise from outside
 * JavaScript — the underlying work keeps running in the background
 * until it settles. The job IS treated as failed (and may be retried
 * or moved to failed_jobs), but a buggy handler that holds a database
 * connection forever still holds it. Documented in `Job.timeout()`.
 */
async function raceWithTimeout<T>(task: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs)
  })

  try {
    return await Promise.race([task, timeout])
  }
  finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Job-dispatch envelope. The shape `Job.dispatch()` / `JobAction.dispatch()`
 * write to the database (`{ jobName, payload, options }`) and to Redis
 * (`{ jobName, payload }`), plus the legacy Laravel-import shape
 * (`{ job: 'App\\Jobs\\Foo', data: … }`).
 *
 * Typed at the worker boundary so the previous `payload: any` couldn't
 * silently leak typos like `payload.payload?.id` reading off undefined
 * properties without a TS hint. (stacksjs/stacks#1872 Q-9.)
 */
/**
 * Execute a queued job payload. Accepts `unknown` and routes through
 * the shared {@link parseEnvelope} (stacksjs/stacks#1884 Q-6) so the
 * database and redis read paths use exactly the same deserializer.
 *
 * Three envelope shapes are accepted:
 *   - **v1** — current shape, written by `createEnvelope`
 *   - **v0 implicit** — pre-#1884 `{ jobName, payload, options? }`
 *   - **Laravel legacy** — `{ job: 'App\\Jobs\\Foo', data }`
 *
 * An unknown-but-newer `envelopeVersion` returns an "unknown-version"
 * error rather than processing — lets a rolling deploy with newer
 * envelopes coexist with older workers that leave those rows for the
 * newer build.
 *
 * Originally added under stacksjs/stacks#1872 Q-9 (payload validation
 * at the worker boundary). The branching shape lived inline; the
 * envelope module is the canonical place now.
 */
function runWithEnvelopeTrace<T>(
  envelope: JobEnvelope,
  queueName: string,
  fn: () => Promise<T>,
): Promise<T> {
  const parent = parseTraceparent(envelope.traceparent, envelope.tracestate)
  if (!parent && !isTracingExporterEnabled())
    return fn()

  const attrs = {
    'kind': 'consumer' as const,
    'messaging.system': 'stacks-queue',
    'messaging.destination.name': queueName,
    'messaging.operation': 'process',
    'job.name': envelope.jobName,
  }

  if (parent) {
    return runWithTraceContext(parent, () => withSpan(`queue.job ${envelope.jobName}`, attrs, () => fn()))
  }

  return withSpan(`queue.job ${envelope.jobName}`, attrs, () => fn())
}

async function executeJobPayload(
  payload: unknown,
  meta: { attempt?: number, maxTries?: number, queue?: string, middleware?: JobMiddleware[] } = {},
): Promise<JobEnvelope> {
  const parsed = parseEnvelope(payload)
  if (!parsed.ok) {
    throw new Error(
      `[queue] Cannot deserialize job envelope: ${parsed.reason}`
      + (parsed.detail ? ` (${parsed.detail})` : ''),
    )
  }

  // Transparently decrypt encrypted job payloads (supports APP_PREVIOUS_KEYS rotation).
  const envelope = await decryptEnvelopePayload(parsed.envelope)
  const { runJob } = await import('./job')
  const resolvedQueue = meta.queue ?? envelope.options?.queue ?? 'default'

  /*
   * The dispatcher's trace id, W3C traceparent child span, and Context snapshot,
   * carried through inside isolated per-job cache-memo and feature-flag scopes.
   */
  await runWithEnvelopeTrace(envelope, resolvedQueue, () => runInJobScopes(() => runJob(envelope.jobName, {
    payload: envelope.payload,
    context: envelope.context,
    traceId: envelope.traceId,
    contextSnapshot: envelope.contextSnapshot,
    inlineJobKey: envelope.inlineJobKey,
    middleware: meta.middleware,
    attempt: meta.attempt,
    maxTries: meta.maxTries ?? envelope.options?.tries,
    queue: meta.queue ?? envelope.options?.queue,
    throwOnRelease: true,
  })))

  return envelope
}

/** The envelope as it is stored, reserved keys included, or undefined when it is not an object. */
function readRawEnvelope(data: unknown): RawJobEnvelope | undefined {
  try {
    const value = typeof data === 'string' ? JSON.parse(data) : data
    return value && typeof value === 'object' && !Array.isArray(value) ? value as RawJobEnvelope : undefined
  }
  catch {
    return undefined
  }
}

/**
 * Process jobs from Redis using bun-queue's worker
 */
async function processJobsFromRedis(queueName: string, concurrency: number, pollIntervalMs = 1000): Promise<void> {
  const { backoffDelayMs, RedisQueue } = await import('./drivers/redis')
  const { queue: queueConfig } = await import('@stacksjs/config')
  // `queueConfig` is typed end-to-end as `StacksOptions['queue']`
  // (stacksjs/stacks#1875 T-6) — the previous `as any` casts on the
  // config read AND the RedisQueue constructor arg silently escaped
  // that typing.
  const redisConfig = queueConfig?.connections?.redis

  if (!redisConfig) {
    throw new Error('Redis queue connection is not configured. Check config/queue.ts')
  }

  const queue = new RedisQueue(queueName, redisConfig as ConstructorParameters<typeof RedisQueue>[1])

  const { emitQueueEvent, getWorkerTracker } = await import('./events')
  const tracker = getWorkerTracker()

  // The breaker paused the queue on this job: stop now, not at the next look.
  const recordFailure = async (): Promise<void> => {
    if (await recordCircuitOutcome(queueName, false))
      queue.holdWorker()
  }

  type RedisWorkerJob = Parameters<Parameters<InstanceType<typeof RedisQueue>['process']>[1]>[0]

  const handleRedisJob = async (bunJob: RedisWorkerJob): Promise<void> => {
    // A job put back on the queue is a new one to bun-queue, so the tries it had
    // used travel in the envelope and are counted on top of bun-queue's own.
    const rawEnvelope = readRawEnvelope(bunJob.data)
    const carriedAttempts = Math.max(0, Number(rawEnvelope?._queueAttemptsMade) || 0)
    const attemptsMade = carriedAttempts + Number(bunJob.attemptsMade ?? 0)
    const maxAttempts = carriedAttempts + Number(bunJob.opts?.attempts ?? 1)
    const uniqueClaim = claimFromEnvelope(rawEnvelope)
    const requeue = async (delaySeconds: number, used: number): Promise<void> => {
      await holdUniqueLock(uniqueClaim, delaySeconds)
      await queue.requeue(bunJob, {
        delaySeconds,
        attemptsMade: used,
        maxAttempts,
        data: rawEnvelope ? { ...rawEnvelope, _queueAttemptsMade: used } : bunJob.data,
      })
    }
    // Record a job that is out of tries. When nothing could be written, the job
    // goes back on the queue instead: returning would complete it, and its
    // payload would be gone. Answers whether it was recorded.
    const recordExhausted = async (error: Error, durationMs: number): Promise<boolean> => {
      const payload = typeof bunJob.data === 'string' ? bunJob.data : JSON.stringify(bunJob.data ?? {})
      const recorded = await recordExhaustedJob(
        { connection: 'redis', queue: queueName, payload },
        error,
        { attempts: attemptsMade + 1, maxAttempts, durationMs },
      ).catch(() => false)
      if (recorded)
        return true

      log.error(`[Queue] Redis job ${bunJob.id} is out of tries but could NOT be persisted to failed_jobs - putting it back on the queue to avoid data loss. Check that the failed_jobs table exists and is writable.`)
      // This try is not counted, so the next one is the last again. If Redis
      // refuses the job too, the original error leaves it in bun-queue's own
      // failed set.
      await requeue(getReservationTtlSec(), attemptsMade).catch((requeueError) => {
        log.error(`[Queue] Redis job ${bunJob.id} could not be put back either:`, requeueError)
        throw error
      })
      return false
    }

    activeJobCount++
    tracker.markActive(workerId)
    const startTime = Date.now()
    // Parse the bun-queue data shape through the same envelope
    // parser the database driver uses (stacksjs/stacks#1884 Q-6).
    // A worker reading redis jobs queued under the old shape (or
    // database jobs migrated by an external tool into redis) will
    // hit the parser's v0-implicit fallback rather than silently
    // dropping the job because of a shape mismatch.
    const parsed = parseEnvelope(bunJob.data)

    if (!parsed.ok) {
      activeJobCount--
      tracker.markIdle(workerId)
      const detail = `${parsed.reason}${parsed.detail ? ` (${parsed.detail})` : ''}`
      log.error(`[Queue] Redis job ${bunJob.id} has unparseable envelope: ${detail}`)
      const unreadable = new Error(`Redis job ${bunJob.id} has an envelope this worker cannot read: ${detail}`)
      // A newer version may be readable by another worker during a deploy, so it
      // uses its tries. Anything else will never parse.
      const retryable = parsed.reason === 'unknown-version'
      if (retryable && attemptsMade + 1 < maxAttempts)
        throw unreadable

      const recorded = await recordExhausted(unreadable, Date.now() - startTime)
      if (recorded && uniqueClaim)
        await releaseUniqueLock(uniqueClaim.key, uniqueClaim.owner).catch(error => log.warn(`[queue] Could not release the unique lock ${uniqueClaim.key}: ${String(error)}`))
      if (recorded)
        await recordFailure()
      if (retryable && recorded)
        throw unreadable

      return
    }

    const data = parsed.envelope

    // The unique lock, released as on the database driver (stacksjs/stacks#3571):
    // `'processing'` once the job starts, `'processed'` once it succeeds or
    // fails for good. Read from the raw data, which carries `_uniqueLock`
    // beside the parsed envelope.
    const releaseLock = async (): Promise<void> => {
      if (uniqueClaim)
        await releaseUniqueLock(uniqueClaim.key, uniqueClaim.owner).catch(error => log.warn(`[queue] Could not release the unique lock ${uniqueClaim!.key}: ${String(error)}`))
    }
    if (uniqueClaim?.until === 'processing')
      await releaseLock()
    const heldLock = uniqueClaim?.until === 'processed' ? uniqueClaim : undefined

    let batchId: string | undefined
    // A long job keeps its unique lock alive, a third of its lifetime at a
    // time, as the database driver's lease heartbeat does.
    const renewLock = async (): Promise<void> => {
      if (heldLock)
        await renewUniqueLock(heldLock).catch(error => log.warn(`[queue] Could not renew the unique lock ${heldLock.key}: ${String(error)}`))
    }
    const lockTimer = heldLock ? setInterval(() => { void renewLock() }, Math.max(1, Math.floor(heldLock.ttl / 3)) * 1000) : undefined
    if (lockTimer && typeof lockTimer === 'object' && 'unref' in lockTimer)
      (lockTimer as { unref: () => void }).unref()

    try {
      const decrypted = await decryptEnvelopePayload(data)
      // Batch membership travels inside the payload, including on encrypted jobs.
      batchId = batchMembershipId(decrypted.payload)

      if (batchId) {
        const { isBatchCancelled } = await import('./batch')

        if (await isBatchCancelled(batchId)) {
          log.info(`[Queue] Skipping Redis job ${bunJob.id} - batch ${batchId} has been cancelled`)
          if (heldLock)
            await releaseLock()
          return
        }
      }

      await emitQueueEvent('job:processing', {
        jobId: String(bunJob.id),
        queueName,
        jobName: data.jobName,
      })
      const { runJob } = await import('./job')
      const redisLease = { heartbeat: async (): Promise<void> => { await bunJob.heartbeat?.(); await renewLock() } }
      await runWithEnvelopeTrace(decrypted, queueName, () => runningLease.run(redisLease, () => runInJobScopes(() => runJob(decrypted.jobName, {
        payload: decrypted.payload,
        context: decrypted.context,
        traceId: decrypted.traceId,
        contextSnapshot: decrypted.contextSnapshot,
        inlineJobKey: decrypted.inlineJobKey,
        attempt: attemptsMade + 1,
        maxTries: carriedAttempts + Number(bunJob.opts?.attempts ?? decrypted.options?.tries ?? 1),
        queue: queueName,
        throwOnRelease: true,
      }))))
      if (heldLock)
        await releaseLock()

      const durationMs = Date.now() - startTime
      tracker.recordCompletion(workerId)
      await recordCircuitOutcome(queueName, true)
      await emitQueueEvent('job:completed', {
        jobId: String(bunJob.id),
        queueName,
        jobName: data.jobName,
        duration: durationMs,
      })
      await recordJobObservability({
        name: decrypted.jobName,
        queue: queueName,
        connection: 'redis',
        status: 'ok',
        durationMs,
        attempts: attemptsMade + 1,
        payload: decrypted.payload,
        startedAt: startTime,
      })

      if (batchId)
        await recordBatchOutcome(batchId, String(bunJob.id))

      // Advance native job chain if present
      if (decrypted.chain) {
        try {
          await advanceJobChain(decrypted)
        }
        catch (chainErr) {
          log.warn(`[Queue] Redis chain advancement failed for job ${bunJob.id}:`, chainErr)
        }
      }

      log.info(`[Queue] Redis job ${bunJob.id} completed`)
    }
    catch (caught) {
      const e = caught instanceof JobReleasedError && caught.cause !== undefined ? toError(caught.cause) : caught
      // Middleware-requested release (WithoutOverlapping / RateLimited / ThrottlesExceptions):
      // reschedule with delay without counting as a failure, cancelling batches, or breaking chains.
      // A release that hides a handler error is that error: bun-queue counts the
      // attempt, and the throttle holds the next one back if it is still open.
      if (e instanceof JobReleasedError) {
        log.info(`[Queue] Redis job ${bunJob.id} released by middleware for ${e.delaySeconds}s`)

        try {
          // Held back before its handler ran, it has used none of its tries.
          await requeue(e.delaySeconds, attemptsMade + (e.handlerRan ? 1 : 0))
        }
        catch (releaseErr) {
          log.warn(`[Queue] Failed to re-delay released Redis job ${bunJob.id}:`, releaseErr)
          throw e
        }

        await recordJobObservability({
          name: data.jobName,
          queue: queueName,
          connection: 'redis',
          status: 'released',
          durationMs: Date.now() - startTime,
          attempts: attemptsMade + 1,
          payload: data.payload,
          startedAt: startTime,
        })
        return
      }

      tracker.recordFailure(workerId)
      const errObj = e instanceof Error ? e : new Error(String(e))
      const failureDurationMs = Date.now() - startTime
      await emitQueueEvent('job:failed', {
        jobId: String(bunJob.id),
        queueName,
        jobName: data.jobName,
        error: errObj,
        duration: failureDurationMs,
        attemptsMade: attemptsMade + 1,
      })
      await recordJobObservability({
        name: data.jobName,
        queue: queueName,
        connection: 'redis',
        status: 'failed',
        durationMs: failureDurationMs,
        attempts: attemptsMade + 1,
        payload: data.payload,
        error: errObj,
        startedAt: startTime,
      })

      log.error(`[Queue] Redis job ${bunJob.id} failed: ${e}`)
      const finalAttempt = isNonRetryableError(e) || attemptsMade + 1 >= maxAttempts

      if (finalAttempt) {
        reportFailedJob(errObj, {
          job: data.jobName,
          jobId: String(bunJob.id),
          queue: queueName,
          connection: 'redis',
          attempts: attemptsMade + 1,
          maxAttempts,
          traceId: data.traceId,
        })
        // Not over yet: the job is back on the queue, still holding its lock, and
        // its batch and chain wait for the outcome that is recorded.
        if (!await recordExhausted(errObj, failureDurationMs))
          return

        await recordFailure()
        if (batchId)
          await recordBatchOutcome(batchId, String(bunJob.id), errObj)
      }

      if (heldLock && finalAttempt)
        await releaseLock()

      if (finalAttempt && data.chain) {
        try {
          await failJobChain(data.chain, errObj)
        }
        catch { /* best-effort */ }
      }

      if (isNonRetryableError(e)) {
        log.info(`[Queue] Redis job ${bunJob.id} hit a non-retryable error - skipping retry`)
        return // resolve without throw → bun-queue skips remaining retries
      }

      if (!finalAttempt) {
        const delay = backoffDelayMs(bunJob.opts?.backoff, Number(bunJob.attemptsMade ?? 0) + 1) / 1000
        await holdUniqueLock(uniqueClaim, delay)
        await raiseQueueEvent('job:retrying', {
          jobId: String(bunJob.id),
          queueName,
          jobName: data.jobName,
          error: errObj,
          attemptsMade: attemptsMade + 1,
          delay,
        })
      }

      throw e // Let bun-queue handle retries
    }
    finally {
      if (lockTimer)
        clearInterval(lockTimer)
      activeJobCount--
      tracker.markIdle(workerId)
    }
  }

  // Registered through `trackInFlight` so `stopProcessor` can await a Redis
  // job the same way it awaits a database one.
  //
  // It could not before. The drain added in stacksjs/stacks#1984 item 3
  // (fdbfbba0ff) awaits the `inFlightJobs` set, and only the database path ever
  // put anything in it, so under the Redis driver the drain had nothing to wait
  // for and returned immediately. A deploy or a SIGTERM killed Redis jobs
  // mid-run while the identical deploy against the database driver waited for
  // them to finish (stacksjs/stacks#2282 item 5).
  //
  // Wrapping at the registration rather than inside the handler keeps the
  // tracked promise the SAME one bun-queue awaits, so a throw still reaches its
  // retry logic unchanged.
  const startTaking = (): void => {
    queue.process(concurrency, (bunJob: RedisWorkerJob) => trackInFlight(handleRedisJob(bunJob)))
    log.info(`Listening for Redis jobs on queue "${queueName}" with concurrency ${concurrency}...`)
  }

  // bun-queue takes jobs by itself, so a paused queue is not skipped here but
  // its polling held, in this process only. bun-queue's own pause, a flag in
  // Redis that `RedisQueue.pause()` sets, is left alone: a queue somebody
  // paused with that stays paused when this one ends, and the other way round.
  const isPaused = createPauseCheck()
  let taking = false
  const followPause = async (): Promise<void> => {
    const paused = await isPaused(queueName)
    if (!workerRunning) return

    if (paused) {
      queue.holdWorker()
    }
    else if (taking) {
      queue.releaseWorker()
    }
    else {
      taking = true
      startTaking()
    }
  }

  // bun-queue polls by itself and only prints when Redis is gone, so ask here.
  // Not awaited: a client that is reconnecting holds the answer back, and the
  // worker still has to stop when it is told to.
  let asking = false
  const checkConnection = async (): Promise<void> => {
    if (asking || !hasQueueEventListeners('queue:error')) return

    asking = true

    try {
      if (!await queue.ping() && workerRunning)
        await raiseQueueError(queueName, new Error(`Redis does not answer for queue "${queueName}"`))
    }
    catch (error) {
      await raiseQueueError(queueName, error)
    }
    finally {
      asking = false
    }
  }

  // Keep the worker alive
  while (workerRunning) {
    if (await checkRestartSignal()) break

    void checkConnection()
    await followPause()
    if (await stopsNow(activeJobCount > 0, () => redisJobsLeft(queue))) break

    await sleep(pollIntervalMs)
  }

  await queue.close()
}

/**
 * Stop the queue processor, draining in-flight jobs within a grace
 * window before returning. The `signalled to stop` flag stops the
 * polling loop from claiming new jobs; any handler that's currently
 * mid-execution gets up to `graceMs` to finish.
 *
 * `graceMs` defaults to 10s (matches the buddy CLI's existing
 * SIGTERM → SIGKILL window). Pass 0 to skip the wait entirely
 * (test runs, CI).
 *
 * When the grace window expires with jobs still active, the function
 * resolves anyway — the reservation-sweep (Q-2) will requeue them on
 * the next worker startup. The alternative (hanging the process
 * forever) is worse than the requeue cost.
 *
 * See stacksjs/stacks#1872 Q-10.
 */
export async function stopProcessor(options: { graceMs?: number } = {}): Promise<void> {
  const graceMs = options.graceMs ?? 10_000
  workerRunning = false

  if (inFlightJobs.size + inFlightDatabaseBatches.size > 0 && graceMs > 0) {
    log.info(`[queue] Draining database reservations and in-flight jobs (grace ${graceMs}ms)`)
    // A claim that commits after the stop signal still starts its jobs, so look
    // again after each round instead of waiting for one snapshot.
    let expired = false
    const drain = (async () => {
      while (!expired && inFlightJobs.size + inFlightDatabaseBatches.size > 0)
        await Promise.allSettled([...inFlightDatabaseBatches, ...inFlightJobs])
    })()
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      graceTimer = setTimeout(() => resolve('timeout'), graceMs)
    })

    try {
      const outcome = await Promise.race([drain.then(() => 'drained' as const), timeout])

      if (outcome === 'timeout' && (inFlightJobs.size > 0 || inFlightDatabaseBatches.size > 0)) {
        log.warn(
          `[queue] Drain timed out with reservations or jobs still active. `
          + `Their reservations will be reclaimed by the next worker's sweep (Q-2).`,
        )
      }
    }
    finally {
      expired = true
      if (graceTimer !== undefined)
        clearTimeout(graceTimer)
    }
  }

  if (workerId) {
    const { getWorkerTracker } = await import('./events')
    getWorkerTracker().unregister(workerId)
  }

  // Here too: on a signal the process exits as soon as this returns, which may
  // be before the polling loop gets to say it.
  await announceWorkerStopped()
  // The queues opened for dispatching from this process (see
  // sharedRedisQueue), so their connections and pollers do not outlive it.
  if (getQueueDriver() === 'redis') {
    const { closeSharedRedisQueues } = await import('./drivers/redis')
    await closeSharedRedisQueues()
  }

  log.info('Queue processor stopped')
}

/**
 * Retry all failed jobs, or those of one queue, and answer how many there were.
 */
export async function executeFailedJobs(queue?: string): Promise<number> {
  const { db } = await import('@stacksjs/database/runtime')
  let query = db.selectFrom('failed_jobs').selectAll()
  if (queue)
    query = query.where('queue', '=', queue)
  const failedJobs = await query.execute()

  // `failed_jobs` is typed from the migration corpus (stacksjs/stacks#2409).
  // Only `id` is read, and it is coerced for the driver's integer width.
  for (const failedJob of failedJobs as Array<Record<string, unknown>>) {
    await retryFailedJob(Number(failedJob.id))
  }

  return failedJobs.length
}

/**
 * Retry a specific failed job
 */
export async function retryFailedJob(id: number): Promise<void> {
  const { db, lockRow, sqliteWriteOptions } = await import('@stacksjs/database/runtime')

  await db.transaction(async (tx) => {
    const failedJob = await lockRow(tx, 'failed_jobs', { id }) as Record<string, unknown> | undefined
    if (!failedJob) {
      throw new Error(`Failed job ${id} not found`)
    }

    // Mark the re-queued payload so that if it fails AGAIN it dead-letters
    // instead of looping back into failed_jobs forever (stacksjs/stacks#1885 /
    // #1984). The marker is a reserved envelope key the worker's terminal-
    // failure path reads; if the payload isn't parseable JSON we re-queue it
    // verbatim (no marker — same as before).
    // The typed failed_jobs row stores the serialized payload as a JSON string.
    const storedPayload = typeof failedJob.payload === 'string' ? failedJob.payload : ''

    // The row lock keeps concurrent retries from queueing the job twice.
    await tx
      .deleteFrom('failed_jobs')
      .where('id', '=', id)
      .execute()

    // Last, and on the connection the job ran on: a Redis or SQS worker never
    // reads the `jobs` table. If the queue refuses it, the transaction rolls
    // back and the failed job is still there.
    await deliverPayload(
      storedConnection(failedJob.connection, storedPayload),
      String(failedJob.queue ?? 'default'),
      payloadForRetry(storedPayload, true),
      { runner: tx },
    )
  }, sqliteWriteOptions())

  log.info(`Failed job ${id} has been re-queued`)
}

// Once the adapter has acknowledged a terminal outcome, a bookkeeping
// error must never retry the handler or record a second outcome.
async function recordBatchOutcome(batchId: string, jobId: string, error?: Error): Promise<void> {
  try {
    const { recordBatchJobCompletion, recordBatchJobFailure } = await import('./batch')
    if (error)
      await recordBatchJobFailure(batchId, jobId, error)
    else
      await recordBatchJobCompletion(batchId)
  }
  catch (cause) {
    log.warn(`[Queue] Could not record job ${jobId} in batch ${batchId}:`, cause)
  }
}

/**
 * Process a single ready job from the in-process memory queue.
 * Returns `true` if a job was popped and handled (completed, released, or failed),
 * or `false` if no ready job was available.
 */
export async function processNextMemoryJob(queueName = 'default'): Promise<boolean> {
  const { getMemoryQueue } = await import('./drivers/memory')
  const mem = getMemoryQueue(queueName)
  const item = mem.pop(queueName)
  if (!item) return false

  activeJobCount++
  const startTime = Date.now()
  const { emitQueueEvent } = await import('./events')

  let parsedEnvelope: JobEnvelope | undefined
  let uniqueClaim: UniqueLockClaim | undefined

  try {
    const rawObj = typeof item.payload === 'string' ? JSON.parse(item.payload) : item.payload
    uniqueClaim = claimFromEnvelope(rawObj)
    const parsed = parseEnvelope(rawObj)

    if (parsed.ok) {
      parsedEnvelope = parsed.envelope
      uniqueClaim ??= claimFromEnvelope(parsed.envelope)
    }
  }
  catch { /* handled in executeJobPayload */ }

  if (uniqueClaim?.until === 'processing')
    await releaseUniqueLock(uniqueClaim.key, uniqueClaim.owner).catch(error => log.warn(`[queue/memory] Could not release unique lock ${uniqueClaim!.key}: ${String(error)}`))
  const releaseProcessedLock = async (): Promise<void> => {
    if (uniqueClaim?.until === 'processed')
      await releaseUniqueLock(uniqueClaim.key, uniqueClaim.owner).catch(error => log.warn(`[queue/memory] Could not release unique lock ${uniqueClaim!.key}: ${String(error)}`))
  }

  let batchId: string | undefined

  try {
    // Membership is part of the payload, including for encrypted jobs.
    if (parsedEnvelope?.encrypted)
      parsedEnvelope = await decryptEnvelopePayload(parsedEnvelope)
    batchId = batchMembershipId(parsedEnvelope?.payload)

    if (batchId) {
      const { isBatchCancelled } = await import('./batch')

      if (await isBatchCancelled(batchId)) {
        mem.ack(item.id)
        await releaseProcessedLock()
        return true
      }
    }

    await emitQueueEvent('job:processing', {
      jobId: item.id,
      queueName,
      jobName: parsedEnvelope?.jobName,
    })

    const maxTries = item.maxTries ?? parsedEnvelope?.options?.tries ?? 1
    const timeoutSec = item.timeout ?? parsedEnvelope?.options?.timeout
    const run = () => executeJobPayload(parsedEnvelope ?? item.payload, {
      middleware: item.middleware,
      attempt: item.attempts,
      maxTries,
      queue: queueName,
    })

    const completed = timeoutSec === undefined
      ? await run()
      : await raceWithTimeout(run(), timeoutSec * 1000, `Job ${item.id} exceeded ${timeoutSec}s timeout`)

    const durationMs = Date.now() - startTime
    const acknowledged = mem.ack(item.id)
    await releaseProcessedLock()
    if (acknowledged)
      await recordCircuitOutcome(queueName, true)
    if (batchId && acknowledged)
      await recordBatchOutcome(batchId, item.id)
    await emitQueueEvent('job:completed', {
      jobId: item.id,
      queueName,
      jobName: parsedEnvelope?.jobName,
      duration: durationMs,
    })
    await recordJobObservability({
      name: completed.jobName || parsedEnvelope?.jobName || `job:${item.id}`,
      queue: queueName,
      connection: 'memory',
      status: 'ok',
      durationMs,
      attempts: item.attempts,
      payload: completed.payload,
      startedAt: startTime,
    })

    if (completed.chain) {
      await advanceJobChain(completed)
    }
  }
  catch (e) {
    const durationMs = Date.now() - startTime
    const maxTries = item.maxTries ?? parsedEnvelope?.options?.tries ?? 1
    const throttled = e instanceof JobReleasedError && e.cause !== undefined
    if (throttled)
      log.warn(`[queue/memory] Job ${item.id} threw and was released by its middleware:`, e.cause)
    const usedTries = item.attempts - item.releases

    if (e instanceof JobReleasedError && !(throttled && usedTries >= maxTries)) {
      await holdUniqueLock(uniqueClaim, e.delaySeconds)
      mem.release(item.id, e.delaySeconds, Date.now(), { heldBack: !e.handlerRan })
      await recordJobObservability({
        name: parsedEnvelope?.jobName || `job:${item.id}`,
        queue: queueName,
        connection: 'memory',
        status: 'released',
        durationMs,
        attempts: item.attempts,
        payload: parsedEnvelope?.payload,
        startedAt: startTime,
      })
    }
    else {
      const errObj = toError(throttled ? e.cause : e)
      await emitQueueEvent('job:failed', {
        jobId: item.id,
        queueName,
        jobName: parsedEnvelope?.jobName,
        error: errObj,
        duration: durationMs,
        attemptsMade: usedTries,
      })
      await recordJobObservability({
        name: parsedEnvelope?.jobName || `job:${item.id}`,
        queue: queueName,
        connection: 'memory',
        status: 'failed',
        durationMs,
        attempts: item.attempts,
        payload: parsedEnvelope?.payload,
        error: errObj,
        startedAt: startTime,
      })

      if (isNonRetryableError(errObj) || usedTries >= maxTries) {
        reportFailedJob(errObj, {
          job: parsedEnvelope?.jobName,
          jobId: item.id,
          queue: queueName,
          connection: 'memory',
          attempts: item.attempts,
          maxAttempts: maxTries,
          traceId: parsedEnvelope?.traceId,
        })
        const failed = mem.fail(item.id, errObj)
        await releaseProcessedLock()
        if (failed)
          await recordCircuitOutcome(queueName, false)
        if (batchId && failed)
          await recordBatchOutcome(batchId, item.id, errObj)

        if (parsedEnvelope?.chain) {
          await failJobChain(parsedEnvelope.chain, errObj)
        }
      }
      else {
        const { backoff, backoffConfig } = backoffSettings(item, parsedEnvelope?.options)
        // By the tries it used: a claim that only held the job back moves no schedule on.
        let retryDelay = 0

        if (backoffConfig) {
          retryDelay = backoffConfigDelayMs(backoffConfig, usedTries) / 1000
        }
        else if (Array.isArray(backoff) && backoff.length > 0) {
          retryDelay = backoff[Math.min(usedTries - 1, backoff.length - 1)] ?? 0
        }
        else if (typeof backoff === 'number' && backoff >= 0) {
          retryDelay = backoff
        }

        await holdUniqueLock(uniqueClaim, retryDelay)

        if (mem.release(item.id, retryDelay)) {
          await raiseQueueEvent('job:retrying', {
            jobId: item.id,
            queueName,
            jobName: parsedEnvelope?.jobName,
            error: errObj,
            attemptsMade: usedTries,
            delay: retryDelay,
          })
        }
      }
    }
  }
  finally {
    activeJobCount--
  }

  return true
}

/**
 * Drain all immediately ready jobs on the in-process memory queue (up to `maxJobs`).
 * Useful in tests and local scripts using `QUEUE_DRIVER=memory`.
 */
export async function drainMemoryQueue(queueName = 'default', maxJobs = 1000): Promise<number> {
  let processed = 0

  while (processed < maxJobs) {
    const didOne = await processNextMemoryJob(queueName)
    if (!didOne) break

    processed++
  }

  return processed
}

/**
 * Worker polling loop for the `memory` queue driver.
 */
/**
 * Whether a Redis queue holds a job that is due, or one waiting for its next
 * try. Jobs being run count too: one moves there a moment before it starts.
 * A job a worker put back is a new one to bun-queue, with no tries made, so it
 * is known by the count its envelope carries.
 */
export async function redisJobsLeft(queue: { getJobCounts: () => Promise<Record<string, number>>, getJobs: (status: 'delayed') => Promise<Array<{ attemptsMade?: number, data?: unknown }>> }): Promise<boolean> {
  const counts = await queue.getJobCounts()
  if ((counts.waiting ?? 0) + (counts.active ?? 0) > 0)
    return true

  return (counts.delayed ?? 0) > 0 && (await queue.getJobs('delayed')).some(job =>
    Number(job.attemptsMade ?? 0) > 0 || readRawEnvelope(job.data)?._queueAttemptsMade !== undefined)
}

async function processJobsFromMemory(queues: string[], concurrency: number, pollIntervalMs = 50): Promise<void> {
  log.info(`Listening for Memory jobs on queues: ${queues.join(', ')}...`)
  const { getMemoryQueue } = await import('./drivers/memory')
  const mem = getMemoryQueue()
  const isPaused = createPauseCheck()
  const slots = new JobSlots(concurrency, error => log.error('[queue/memory] Unexpected error processing a job:', error), remainingWorkerJobs)
  let nextQueue = 0

  while (workerRunning) {
    if (await checkRestartSignal()) break

    let anyProcessed = false

    for (const { queue: q, next } of rotate(queues, nextQueue)) {
      if (!workerRunning || slots.free === 0) break
      // Asked only when there is a job to take: this loop turns too often to ask each time.
      if (mem.readySize(q) === 0 || await isPaused(q)) continue
      if (!workerRunning) break

      const ready = Math.min(slots.free, mem.readySize(q))
      for (let i = 0; i < ready; i++)
        slots.start(() => trackInFlight(processNextMemoryJob(q)))

      if (ready > 0) {
        anyProcessed = true
        nextQueue = next
      }
    }
    // Every job of the store is this process' own, so one waiting for its next try is still to come.
    const left = () => queues.some(q => mem.readySize(q) > 0 || mem.all(q).some(job => job.reservedAt === null && job.attempts > 0))
    if (!anyProcessed && await stopsNow(slots.busy, left)) break

    if (workerRunning && !anyProcessed)
      await slots.idle(pollIntervalMs)
  }

  await slots.drain()
}

/**
 * Worker polling loop for the `sqs` queue driver.
 */
async function processJobsFromSqs(queues: string[], concurrency: number, pollIntervalMs = 500): Promise<void> {
  const { getConfiguredSqsQueue } = await import('./drivers/sqs')
  const { emitQueueEvent } = await import('./events')
  const sqsClients = new Map<string, Awaited<ReturnType<typeof getConfiguredSqsQueue>>>()
  const getSqsClient = async (q: string) => {
    let client = sqsClients.get(q)

    if (!client) {
      client = await getConfiguredSqsQueue(q)
      sqsClients.set(q, client)
    }

    return client
  }

  log.info(`Listening for SQS jobs on queues: ${queues.join(', ')}...`)
  const isPaused = createPauseCheck()
  const slots = new JobSlots(concurrency, error => log.error('[queue/sqs] Unexpected error processing a message:', error), remainingWorkerJobs)
  let nextQueue = 0

  while (workerRunning) {
    if (await checkRestartSignal()) break

    let anyProcessed = false

    for (const { queue: q, next } of rotate(queues, nextQueue)) {
      if (!workerRunning || slots.free === 0) break
      if (await isPaused(q)) continue
      if (!workerRunning) break

      try {
        const sqs = await getSqsClient(q)
        const receiveVisibilitySec = Math.min(43_200, Math.max(30, Math.floor(getReservationTtlSec())))
        const messages = await sqs.receiveMessage({
          queue: q,
          maxNumberOfMessages: Math.min(slots.free, 10),
          visibilityTimeout: receiveVisibilitySec,
        })
        if (messages.length === 0) continue
        // A long poll waits up to 20 seconds, and the queue may have been paused
        // meanwhile. SQS counts the receive, so it is recorded as a hold.
        if (await isPaused(q)) {
          await Promise.all(messages.map(async (msg) => {
            await recordMessageHold(msg.messageId).catch(error => log.warn(`[queue/sqs] Could not record that message ${msg.messageId} was held back, so this counts as one of its tries:`, error))
            await sqs.changeMessageVisibility(msg.receiptHandle, 0, q).catch(error => log.warn(`[queue/sqs] Could not put message ${msg.messageId} back on its paused queue; it returns by itself in ${receiveVisibilitySec}s:`, error))
          }))
          continue
        }

        anyProcessed = true
        nextQueue = next

        for (const msg of messages) slots.start(() => trackInFlight((async () => {
          activeJobCount++
          const startTime = Date.now()
          let parsedEnvelope: JobEnvelope | undefined
          let uniqueClaim: UniqueLockClaim | undefined

          try {
            const rawObj = JSON.parse(msg.body)
            uniqueClaim = claimFromEnvelope(rawObj)
            const parsed = parseEnvelope(rawObj)

            if (parsed.ok) {
              parsedEnvelope = parsed.envelope
              uniqueClaim ??= claimFromEnvelope(parsed.envelope)
            }
          }
          catch { /* handled in executeJobPayload */ }

          if (uniqueClaim?.until === 'processing')
            await releaseUniqueLock(uniqueClaim.key, uniqueClaim.owner).catch(error => log.warn(`[queue/sqs] Could not release unique lock ${uniqueClaim!.key}: ${String(error)}`))
          const releaseProcessedLock = async (): Promise<void> => {
            if (uniqueClaim?.until === 'processed')
              await releaseUniqueLock(uniqueClaim.key, uniqueClaim.owner).catch(error => log.warn(`[queue/sqs] Could not release unique lock ${uniqueClaim!.key}: ${String(error)}`))
          }

          const declared = parsedEnvelope?.jobName
            ? await (await import('./job')).jobDefaults(parsedEnvelope.jobName)
            : {}
          const visibilityTtlSec = Math.min(
            43_200,
            Math.max(
              30,
              Math.floor(readJobLeaseSec(parsedEnvelope) ?? declared.lease?.ttlSeconds ?? getReservationTtlSec()),
            ),
          )
          const extendVisibility = async (): Promise<void> => {
            await sqs.changeMessageVisibility(msg.receiptHandle, visibilityTtlSec, q).catch((visErr) => {
              log.warn(`[queue/sqs] Failed to extend visibility for message ${msg.messageId}:`, visErr)
            })
            if (uniqueClaim?.until === 'processed')
              await renewUniqueLock(uniqueClaim).catch(() => {})
          }
          const heartbeatIntervalSec = Math.max(10, Math.floor(Math.min(receiveVisibilitySec, visibilityTtlSec) / 3))
          const visibilityTimer = setInterval(() => {
            void extendVisibility()
          }, heartbeatIntervalSec * 1000)
          if (typeof visibilityTimer === 'object' && visibilityTimer && 'unref' in visibilityTimer)
            (visibilityTimer as { unref: () => void }).unref()

          let batchId: string | undefined
          let acknowledging = false
          const acknowledge = async (): Promise<void> => {
            acknowledging = true
            await sqs.deleteMessage(msg.receiptHandle, q)
            if (holds)
              await forgetMessageHolds(msg.messageId).catch(error => log.warn(`[queue/sqs] Could not forget the holds of message ${msg.messageId}: ${String(error)}`))
            await releaseProcessedLock()
          }
          // SQS counts every receive. One that ended with the job held back (rate
          // limit, overlap) used none of its tries, so those come off the count.
          const received = Math.max(1, Number(msg.attributes?.ApproximateReceiveCount) || 1)
          const holds = received > 1 ? await messageHolds(msg.messageId) : 0
          const attempts = Math.max(1, received - (holds ?? 0))
          const maxTries = Number(parsedEnvelope?.options?.tries ?? declared.tries ?? 1)

          try {
            if (parsedEnvelope?.encrypted)
              parsedEnvelope = await decryptEnvelopePayload(parsedEnvelope)
            batchId = batchMembershipId(parsedEnvelope?.payload)

            if (batchId) {
              const { isBatchCancelled } = await import('./batch')

              if (await isBatchCancelled(batchId)) {
                await acknowledge()
                return
              }
            }

            const event = { jobId: msg.messageId, queueName: q, jobName: parsedEnvelope?.jobName }
            // SQS does not say why a message came back. After its last try it is
            // only here because the worker that had it never finished.
            if (holds !== undefined && attempts > maxTries)
              await raiseQueueEvent('job:stalled', event)
            await emitQueueEvent('job:processing', event)
            // Every way a job ends deletes its message or puts it back with a delay
            // on purpose, so one that comes back with no tries left was cut off
            // mid-run. Without this it ran, and killed its worker, until SQS
            // expired it or the queue's own redrive policy, if it has one, took it.
            // Not judged when the holds are unknown: the count would accuse a job
            // that a rate limit held back.
            if (holds !== undefined && attempts - 1 >= maxTries + MAX_CRASH_RECOVERIES)
              throw new JobAttemptsExhaustedError(parsedEnvelope?.jobName || `SQS message ${msg.messageId}`, attempts - 1)

            const timeoutSec = readJobTimeoutSec(parsedEnvelope) ?? declared.timeout
            const runSqsJob = () => runningLease.run({ heartbeat: extendVisibility }, () => executeJobPayload(parsedEnvelope ?? msg.body, {
              attempt: attempts,
              maxTries,
              queue: q,
            }))
            const completed = timeoutSec === undefined
              ? await runSqsJob()
              : await raceWithTimeout(
                  runSqsJob(),
                  timeoutSec * 1000,
                  `SQS job ${msg.messageId} exceeded ${timeoutSec}s timeout`,
                )
            await acknowledge()
            await recordCircuitOutcome(q, true)
            if (batchId)
              await recordBatchOutcome(batchId, msg.messageId)
            await emitQueueEvent('job:completed', { ...event, duration: Date.now() - startTime })
            await recordJobObservability({
              name: completed.jobName || parsedEnvelope?.jobName || `sqs:${msg.messageId}`,
              queue: q,
              connection: 'sqs',
              status: 'ok',
              durationMs: Date.now() - startTime,
              attempts,
              payload: completed.payload,
              startedAt: startTime,
            })

            if (completed.chain) {
              await advanceJobChain(completed)
            }
          }
          catch (caught) {
            const throttled = caught instanceof JobReleasedError && caught.cause !== undefined
            if (throttled)
              log.warn(`[queue/sqs] Message ${msg.messageId} threw and was released by its middleware:`, caught.cause)
            const e = throttled && attempts >= maxTries ? toError(caught.cause) : caught
            // A failed delete can be redelivered. Never turn it (or a failure
            // after acknowledgment) into a second terminal outcome.
            if (acknowledging) throw e

            const durationMs = Date.now() - startTime

            if (e instanceof JobReleasedError) {
              if (!e.handlerRan)
                await recordMessageHold(msg.messageId).catch(error => log.warn(`[queue/sqs] Could not record that message ${msg.messageId} was held back, so this counts as one of its tries:`, error))
              await holdUniqueLock(uniqueClaim, e.delaySeconds)
              await sqs.changeMessageVisibility(msg.receiptHandle, e.delaySeconds, q).catch(() => {})
              await recordJobObservability({
                name: parsedEnvelope?.jobName || `sqs:${msg.messageId}`,
                queue: q,
                connection: 'sqs',
                status: 'released',
                durationMs,
                attempts,
                payload: parsedEnvelope?.payload,
                startedAt: startTime,
              })
            }
            else {
              const errObj = toError(e)
              const event = { jobId: msg.messageId, queueName: q, jobName: parsedEnvelope?.jobName, error: errObj, attemptsMade: attempts }
              await emitQueueEvent('job:failed', { ...event, duration: durationMs })
              await recordJobObservability({
                name: parsedEnvelope?.jobName || `sqs:${msg.messageId}`,
                queue: q,
                connection: 'sqs',
                status: 'failed',
                durationMs,
                attempts,
                payload: parsedEnvelope?.payload,
                error: errObj,
                startedAt: startTime,
              })

              if (isNonRetryableError(errObj) || attempts >= maxTries) {
                reportFailedJob(errObj, {
                  job: parsedEnvelope?.jobName,
                  jobId: msg.messageId,
                  queue: q,
                  connection: 'sqs',
                  attempts,
                  maxAttempts: maxTries,
                  traceId: parsedEnvelope?.traceId,
                })
                const persisted = await recordExhaustedJob(
                  { connection: 'sqs', queue: q, payload: msg.body },
                  errObj,
                  { attempts, maxAttempts: maxTries, durationMs },
                ).catch(() => false)

                if (persisted) {
                  await acknowledge()
                  await recordCircuitOutcome(q, false)
                  if (batchId)
                    await recordBatchOutcome(batchId, msg.messageId, errObj)

                  if (parsedEnvelope?.chain) {
                    await failJobChain(parsedEnvelope.chain, errObj)
                  }
                }
                else {
                  log.error(`[queue/sqs] Refusing to delete exhausted message ${msg.messageId} because failed_jobs persistence failed`)
                }
              }
              else {
                // The same backoff the database driver uses: the job's declared
                // backoff when the envelope has none, Retry-After, jitter. SQS
                // caps a visibility timeout at 12 hours.
                const delay = Math.min(
                  Math.round(retryDelaySeconds(backoffSettings(parsedEnvelope?.options, declared), attempts, errObj)),
                  SQS_MAX_VISIBILITY_SECONDS,
                )
                await holdUniqueLock(uniqueClaim, delay)
                const putBack = await sqs.changeMessageVisibility(msg.receiptHandle, delay, q).then(() => true, () => false)
                if (putBack)
                  await raiseQueueEvent('job:retrying', { ...event, delay })
              }
            }
          }
          finally {
            clearInterval(visibilityTimer)
            activeJobCount--
          }
        })()))
      }
      catch (err) {
        log.error(`[queue/sqs] Poll error on queue "${q}":`, err)
        await raiseQueueError(q, err)
        await sleep(1000)
      }
    }
    // A short poll asks only some of SQS' servers, so no message is not yet an empty queue.
    const left = async (): Promise<boolean> => {
      try {
        for (const q of queues) {
          const { ApproximateNumberOfMessages } = await (await getSqsClient(q)).getQueueAttributes(['ApproximateNumberOfMessages'], q)
          if (Number(ApproximateNumberOfMessages) !== 0)
            return true
        }

        return false
      }
      catch (err) {
        log.error('[queue/sqs] Could not ask how many messages are left:', err)
        return true
      }
    }

    if (!anyProcessed && await stopsNow(slots.busy, left)) break

    if (workerRunning && !anyProcessed)
      await slots.idle(pollIntervalMs)
  }

  await slots.drain()
}

/**
 * Permanently delete a single failed job by numeric `id` or string `uuid`
 * (used by `buddy queue:forget`). Returns `true` if a record was removed.
 */
export async function forgetFailedJob(id: number | string): Promise<boolean> {
  const driver = getQueueDriver()

  if (driver === 'memory') {
    const { getMemoryQueue } = await import('./drivers/memory')
    return getMemoryQueue().forgetFailed(String(id))
  }

  return await runQueueWrite(async (runner) => {
    const asNumber = typeof id === 'number' ? id : (/^\d+$/.test(String(id)) ? Number(id) : Number.NaN)
    const query = Number.isFinite(asNumber)
      ? runner.deleteFrom('failed_jobs').where('id', '=', asNumber)
      : runner.deleteFrom('failed_jobs').where('uuid', '=', String(id))
    const result = await query.executeTakeFirst()
    return updatedRowCount(result) > 0
  })
}

/**
 * Delete failed jobs older than `hours` hours (default 24h; pass `0` to prune
 * all failed jobs). Used by `buddy queue:prune-failed`. Returns deleted count.
 */
export async function pruneFailedJobs(hours = 24): Promise<number> {
  const driver = getQueueDriver()

  if (driver === 'memory') {
    const { getMemoryQueue } = await import('./drivers/memory')
    return getMemoryQueue().pruneFailed(hours)
  }

  return await runQueueWrite(async (runner) => {
    if (hours <= 0) {
      const result = await runner.deleteFrom('failed_jobs').executeTakeFirst()
      return updatedRowCount(result)
    }

    const cutoff = new Date(Date.now() - hours * 3600 * 1000)
      .toISOString()
      .slice(0, 19)
      .replace('T', ' ')
    const result = await runner
      .deleteFrom('failed_jobs')
      .where('failed_at', '<', cutoff)
      .executeTakeFirst()
    return updatedRowCount(result)
  })
}

/**
 * Get the count of currently active (processing) jobs
 */
export function getActiveJobCount(): number {
  return activeJobCount
}

/**
 * Check if the worker is currently running
 */
export function isWorkerRunning(): boolean {
  return workerRunning
}

/**
 * Helper: sleep for a given number of milliseconds
 */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
