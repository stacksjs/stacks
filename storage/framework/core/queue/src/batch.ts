import { batchMemberPayload, batchTerminalPayload } from './batch-payload'
/**
 * Job Batch System
 *
 * Allows grouping multiple jobs into a batch with lifecycle callbacks,
 * progress tracking, cancellation support, and failure tolerance.
 *
 * Inspired by Laravel's Bus::batch() API.
 *
 * @example
 * ```typescript
 * import { Batch } from '@stacksjs/queue'
 *
 * const batch = await Batch.create([
 *   new Job({ name: 'ProcessPodcast', handle: async (data) => { ... } }),
 *   new Job({ name: 'OptimizePodcast', handle: async (data) => { ... } }),
 * ])
 *   .name('Process Podcasts')
 *   .allowFailures()
 *   .onQueue('podcasts')
 *   .then(async (_batch) => {
 *     console.log('All jobs completed!')
 *   })
 *   .catch(async (_batch, error) => {
 *     console.log('A job failed:', error)
 *   })
 *   .finally(async (_batch) => {
 *     console.log('Batch finished')
 *   })
 *   .dispatch()
 * ```
 */

import type { JobName, JobPayload } from './job'
import { isAbsolute, resolve, sep } from 'node:path'
import process from 'node:process'
import { RedisClient } from 'bun'
import { enqueueAfterCommit, enqueueAfterTransaction, isInTransaction } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import type { Job, JobPayloadArgs } from './action'
import { resolveQueueDriver } from './driver'
import { ExpiringRegistry } from './expiring-registry'
import { isMissingTableError } from './missing-table'
import { updatedRowCount } from './utils'

function getQueueDriver(): string {
  return resolveQueueDriver()
}

/**
 * Batch status
 */
export type BatchStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled'

/**
 * A pending job within a batch (job + optional payload).
 *
 * Generic over the job's payload so a typed `Job<T>` can be batched: `Job`
 * alone means `Job<unknown>`, and a job whose `handle` takes a specific
 * payload is not assignable to that (handlers are contravariant in their
 * payload). Build entries with {@link batchable} to have the payload checked
 * against the job.
 */
export interface BatchableJob<T = unknown> {
  job: Job<T>
  payload?: T
}

/** Normalized job + payload entry stored inside a batch regardless of per-job payload type. */
export interface StoredBatchJob {
  readonly job: Job<never>
  readonly payload?: unknown
}

/** Any typed job or batchable job entry accepted by `Batch.create`, `PendingBatch`, and `DispatchedBatch.add`. */
export type BatchEntry = Job<never> | StoredBatchJob

/**
 * One batch entry whose payload is type-checked against its job:
 * `Batch.create(countries.map(c => batchable(BuildCountryJob, { country: c })))`.
 */
export function batchable<T>(job: Job<T>, ...payload: JobPayloadArgs<T>): BatchableJob<T> {
  return payload.length > 0 ? { job, payload: payload[0] } : { job }
}

type BatchJobPayloadField<T> = unknown extends T
  ? { payload?: T }
  : undefined extends T
    ? { payload?: T }
    : { payload: T }

/**
 * Persistent batch handler shape (stacksjs/stacks#1883).
 *
 * Survives worker restart by being JSON-serialized into the
 * `job_batches.then_handler` / `catch_handler` / `finally_handler`
 * columns. The winning worker (the one that flips
 * `pending_jobs = 0 → finished_at`) reads + dispatches these on
 * completion, so a batch that finishes after the dispatching
 * process died still fires its terminal callbacks.
 *
 * Two shapes:
 *   - `job`    — dispatch a queued job by name; the worker fires
 *                the job through `Jobs.dispatch(name, payload)`
 *   - `module` — load a module and invoke a named export; payload
 *                is passed through. Useful for in-process side-
 *                effects that don't warrant their own job (e.g.
 *                cleanup helpers, simple notifications).
 *
 * Inline function callbacks (the existing `.then(fn)` API) stay
 * supported as a process-local convenience — they continue to live
 * in the in-memory registry alongside any persistent handler. The
 * winning worker fires both: any in-memory callbacks AND the
 * persistent handler if one was registered.
 */
export type PersistentBatchHandler =
  | { [N in JobName]: { kind: 'job', name: N } & BatchJobPayloadField<JobPayload<N>> }[JobName]
  | { kind: 'module', module: string, export: string, payload?: unknown }

/**
 * Batch record stored in the database
 */
export interface BatchRecord {
  id: string
  name: string
  total_jobs: number
  pending_jobs: number
  failed_jobs: number
  failed_job_ids: string
  options: string
  cancelled_at: string | null
  created_at: string
  finished_at: string | null
  /**
   * JSON-serialized {@link PersistentBatchHandler} or null.
   * Optional in the type because the columns are added by the
   * `job_batches` migration after #1883 landed — older deployments
   * may have batch rows without these columns. Reads tolerate
   * absence (treated as `null`).
   */
  then_handler?: string | null
  catch_handler?: string | null
  finally_handler?: string | null
}

/**
 * Batch options for callbacks and behavior
 */
export interface BatchOptions {
  name?: string
  queue?: string
  allowFailures?: boolean
  thenCallbacks: Array<(batch: PendingBatch | DispatchedBatch) => Promise<void> | void>
  catchCallbacks: Array<(batch: PendingBatch | DispatchedBatch, error: Error) => Promise<void> | void>
  finallyCallbacks: Array<(batch: PendingBatch | DispatchedBatch) => Promise<void> | void>
  progressCallbacks: Array<(batch: PendingBatch | DispatchedBatch) => Promise<void> | void>
  /**
   * Persistent terminal handlers (stacksjs/stacks#1883). Survives
   * worker restart by being JSON-serialized into the batch row.
   * Each slot holds at most one handler — callers needing multiple
   * actions should fan out from a single job.
   */
  thenHandler?: PersistentBatchHandler
  catchHandler?: PersistentBatchHandler
  finallyHandler?: PersistentBatchHandler
}

/**
 * PendingBatch - a batch that has been configured but not yet dispatched
 */
export class PendingBatch {
  private jobs: StoredBatchJob[]
  private options: BatchOptions = {
    thenCallbacks: [],
    catchCallbacks: [],
    finallyCallbacks: [],
    progressCallbacks: [],
  }

  constructor(jobs: readonly BatchEntry[]) {
    this.jobs = jobs.map(j => 'job' in j ? j : { job: j })
  }

  /**
   * Set a name for the batch
   */
  name(name: string): this {
    this.options.name = name
    return this
  }

  /**
   * Set the queue for all jobs in the batch
   */
  onQueue(queue: string): this {
    this.options.queue = queue
    return this
  }

  /**
   * Allow the batch to continue processing even when a job fails
   */
  allowFailures(): this {
    this.options.allowFailures = true
    return this
  }

  /**
   * Register a callback to run when all jobs in the batch complete successfully
   */
  then(callback: (batch: PendingBatch | DispatchedBatch) => Promise<void> | void): this {
    this.options.thenCallbacks.push(callback)
    return this
  }

  /**
   * Register a callback to run when a job in the batch fails
   */
  catch(callback: (batch: PendingBatch | DispatchedBatch, error: Error) => Promise<void> | void): this {
    this.options.catchCallbacks.push(callback)
    return this
  }

  /**
   * Register a callback to run when the batch finishes (regardless of success/failure)
   */
  finally(callback: (batch: PendingBatch | DispatchedBatch) => Promise<void> | void): this {
    this.options.finallyCallbacks.push(callback)
    return this
  }

  /**
   * Register a callback to run on each job completion (for progress tracking)
   */
  progress(callback: (batch: PendingBatch | DispatchedBatch) => Promise<void> | void): this {
    this.options.progressCallbacks.push(callback)
    return this
  }

  /**
   * Register a PERSISTENT then-handler that survives worker restart
   * (stacksjs/stacks#1883). The handler is serialized into the
   * `job_batches` row so the winning worker can dispatch/invoke it
   * even if the dispatching process is gone.
   *
   * Pass `{ kind: 'job', name, payload? }` to dispatch a queued
   * job, or `{ kind: 'module', module, export, payload? }` to
   * invoke a named export from a module file.
   *
   * Inline `.then(fn)` callbacks continue to work as a process-
   * local convenience — the framework fires both when present.
   *
   * @example
   * ```ts
   * // Queue job — survives worker restart
   * batch.thenHandler({ kind: 'job', name: 'NotifyComplete', payload: { reportId } })
   *
   * // Module export
   * batch.thenHandler({ kind: 'module', module: './handlers', export: 'onBatchDone' })
   * ```
   */
  thenHandler(handler: PersistentBatchHandler): this {
    this.options.thenHandler = handler
    return this
  }

  /**
   * Persistent catch-handler. Fires when any job in the batch
   * fails (unless `allowFailures` is set). See {@link thenHandler}
   * for shape.
   */
  catchHandler(handler: PersistentBatchHandler): this {
    this.options.catchHandler = handler
    return this
  }

  /**
   * Persistent finally-handler. Fires regardless of success or
   * failure on batch completion / cancellation. See
   * {@link thenHandler} for shape.
   */
  finallyHandler(handler: PersistentBatchHandler): this {
    this.options.finallyHandler = handler
    return this
  }

  /**
   * Dispatch the batch - creates a batch record and dispatches all jobs
   */
  async dispatch(): Promise<DispatchedBatch> {
    const batchId = crypto.randomUUID()
    const totalJobs = this.jobs.length

    if (totalJobs === 0) {
      throw new Error('Cannot dispatch an empty batch')
    }

    // Testing fake mode: record batch without touching DB/Redis
    const { isFaked, getFakeQueue } = await import('./testing')

    if (isFaked()) {
      getFakeQueue()?.recordBatch(
        this.jobs.map(entry => ({
          name: entry.job.name || entry.job.constructor.name || 'UnknownJob',
          payload: entry.payload,
        })),
        {
          batchId,
          name: this.options.name,
          queue: this.options.queue || 'default',
          allowFailures: this.options.allowFailures,
        },
      )
      return new DispatchedBatch(batchId)
    }

    const driver = getQueueDriver()

    // Store batch record. Persistent handlers are JSON-serialized
    // into dedicated columns so the worker can fire them after a
    // restart (stacksjs/stacks#1883). Inline callbacks stay in the
    // in-memory registry for process-local convenience — both
    // mechanisms fire on completion.
    const store = await storeBatchRecord({
      id: batchId,
      name: this.options.name || '',
      total_jobs: totalJobs,
      pending_jobs: totalJobs,
      failed_jobs: 0,
      failed_job_ids: '[]',
      options: JSON.stringify({
        queue: this.options.queue,
        allowFailures: this.options.allowFailures || false,
      }),
      cancelled_at: null,
      created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
      finished_at: null,
      then_handler: this.options.thenHandler ? JSON.stringify(this.options.thenHandler) : null,
      catch_handler: this.options.catchHandler ? JSON.stringify(this.options.catchHandler) : null,
      finally_handler: this.options.finallyHandler ? JSON.stringify(this.options.finallyHandler) : null,
    })

    // Register batch callbacks in memory
    registerBatchCallbacks(batchId, this.options)
    forgetBatchOnRollback(batchId, store)

    // Emit batch:added event
    try {
      const { emitQueueEvent } = await import('./events')
      await emitQueueEvent('batch:added', {
        jobId: batchId,
        data: { name: this.options.name, totalJobs },
      })
    }
    catch {
      // Events are optional
    }

    // Dispatch all jobs with batch metadata
    for (let i = 0; i < this.jobs.length; i++) {
      const entry = this.jobs[i]
      if (!entry) continue

      const { job, payload } = entry
      const jobPayload = batchMemberPayload(payload, batchId, i)

      // Apply batch queue without mutating the shared Job singleton
      const targetJob = this.options.queue && !job.queue
        ? Object.assign(Object.create(Object.getPrototypeOf(job)), job, { queue: this.options.queue })
        : job

      if (driver === 'sync') {
        if (await isBatchCancelled(batchId))
          break
        // For sync driver, execute immediately and track
        try {
          await targetJob.dispatchNow(jobPayload as never)
          await recordBatchJobCompletion(batchId)
        }
        catch (error) {
          await recordBatchJobFailure(batchId, `${batchId}:${i}`, error as Error)
        }
      }
      else {
        try {
          await targetJob.dispatch(jobPayload as never)
        }
        catch (error) {
          // The record counts every member, so without the missing ones the
          // batch would wait forever. The caller gets the error and no batch
          // to work with: cancel it, so members already queued do not run
          // beside the ones a second attempt dispatches.
          await new DispatchedBatch(batchId).cancel()
            .catch(cancelError => log.error(`[Batch] Could not cancel partly dispatched batch ${batchId}:`, cancelError))
          throw error
        }
      }
    }

    log.info(`[Batch] Dispatched batch "${this.options.name || batchId}" with ${totalJobs} jobs`)

    return new DispatchedBatch(batchId)
  }

  /**
   * Get the jobs in this pending batch
   */
  getJobs(): StoredBatchJob[] {
    return [...this.jobs]
  }

  /**
   * Get the batch options
   */
  getOptions(): BatchOptions {
    return this.options
  }
}

/**
 * DispatchedBatch - a batch that has been dispatched and can be inspected
 */
export class DispatchedBatch {
  readonly id: string

  constructor(id: string) {
    this.id = id
  }

  /**
   * Get the batch record from storage
   */
  async fresh(): Promise<BatchRecord | null> {
    return getBatchRecord(this.id)
  }

  /**
   * Get the batch name
   */
  async getName(): Promise<string> {
    const record = await this.fresh()
    return record?.name || ''
  }

  /**
   * Get total job count
   */
  async totalJobs(): Promise<number> {
    const record = await this.fresh()
    return record?.total_jobs || 0
  }

  /**
   * Get pending job count
   */
  async pendingJobs(): Promise<number> {
    const record = await this.fresh()
    return record?.pending_jobs || 0
  }

  /**
   * Get failed job count
   */
  async failedJobs(): Promise<number> {
    const record = await this.fresh()
    return record?.failed_jobs || 0
  }

  /**
   * Get completed job count
   */
  async completedJobs(): Promise<number> {
    const record = await this.fresh()
    if (!record) return 0

    return record.total_jobs - record.pending_jobs
  }

  /**
   * Get progress percentage (0-100)
   */
  async progress(): Promise<number> {
    const record = await this.fresh()
    if (!record || record.total_jobs === 0) return 0

    const completed = record.total_jobs - record.pending_jobs
    return Math.round((completed / record.total_jobs) * 100)
  }

  /**
   * Check if the batch has finished (all jobs completed or failed)
   */
  async finished(): Promise<boolean> {
    const record = await this.fresh()
    return record?.finished_at != null
  }

  /**
   * Check if the batch has been cancelled
   */
  async cancelled(): Promise<boolean> {
    const record = await this.fresh()
    return record?.cancelled_at != null
  }

  /**
   * Check if the batch has failures
   */
  async hasFailures(): Promise<boolean> {
    const record = await this.fresh()
    return (record?.failed_jobs || 0) > 0
  }

  /**
   * Get the IDs of failed jobs
   */
  async failedJobIds(): Promise<string[]> {
    const record = await this.fresh()
    if (!record) return []

    try {
      return JSON.parse(record.failed_job_ids || '[]')
    }
    catch {
      return []
    }
  }

  /**
   * Cancel the batch - prevents remaining jobs from processing
   */
  async cancel(): Promise<void> {
    const existing = await this.fresh()
    if (!existing || existing.cancelled_at)
      return

    const cancelledNow = await locateBatch(this.id) === 'redis'
      ? await cancelBatchInRedis(this.id)
      : await cancelBatchInDatabase(this.id)

    if (!cancelledNow)
      return

    log.info(`[Batch] Cancelled batch ${this.id}`)

    // Run finally callbacks once, then clean up in-memory callbacks
    const callbacks = getBatchCallbacks(this.id)

    if (callbacks) {
      for (const cb of callbacks.finallyCallbacks) {
        try {
          await cb(this)
        }
        catch (e) {
          log.error(`[Batch] Error in finally callback for batch ${this.id}:`, e)
        }
      }

      removeBatchCallbacks(this.id)
    }

    const persistentFinally = parsePersistentHandler(existing.finally_handler)
    if (persistentFinally)
      await firePersistentHandler(persistentFinally, this.id)
  }

  /**
   * Add more jobs to the batch
   */
  async add(jobs: readonly BatchEntry[]): Promise<void> {
    const record = await this.fresh()
    if (!record) throw new Error(`Batch ${this.id} not found`)
    if (record.cancelled_at) throw new Error(`Batch ${this.id} has been cancelled`)
    if (record.finished_at) throw new Error(`Batch ${this.id} has already finished`)

    const batchableJobs = jobs.map(j => 'job' in j ? j : { job: j })

    // The checks above read the record; this write re-checks the same two
    // columns as part of the increment. A batch cancelled in between refuses
    // here rather than being grown with jobs that will never be drained, and
    // nothing is dispatched.
    const grew = await incrementBatchCounters(this.id, batchableJobs.length)
    if (!grew)
      throw new Error(`Batch ${this.id} was cancelled, finished or deleted before the jobs could be added`)

    // Dispatch the new jobs
    const options = JSON.parse(record.options || '{}')

    for (let i = 0; i < batchableJobs.length; i++) {
      const entry = batchableJobs[i]
      if (!entry) continue

      const { job, payload } = entry
      const jobPayload = batchMemberPayload(payload, this.id, record.total_jobs + i)

      // Apply batch queue without mutating the shared Job singleton
      const targetJob = options.queue && !job.queue
        ? Object.assign(Object.create(Object.getPrototypeOf(job)), job, { queue: options.queue })
        : job

      try {
        await targetJob.dispatch(jobPayload as never)
      }
      catch (error) {
        // These were already counted as pending. Record the ones that never
        // reached the queue as failed, so the batch can still finish.
        const cause = error instanceof Error ? error : new Error(String(error))
        for (let missing = i; missing < batchableJobs.length; missing++)
          await recordBatchJobFailure(this.id, `${this.id}:${record.total_jobs + missing}`, cause)
        throw error
      }
    }

    log.info(`[Batch] Added ${batchableJobs.length} jobs to batch ${this.id}`)
  }

  /**
   * Delete the batch record
   */
  async delete(): Promise<void> {
    await deleteBatchRecord(this.id)
    removeBatchCallbacks(this.id)
  }
}

/**
 * Create a new pending batch
 *
 * @example
 * ```typescript
 * const batch = Batch.create([job1, job2, job3])
 *   .name('My Batch')
 *   .then(async (_batch) => console.log('Done!'))
 *   .dispatch()
 * ```
 */
export class Batch {
  /**
   * Create a new pending batch from an array of jobs
   */
  static create(jobs: readonly BatchEntry[]): PendingBatch {
    return new PendingBatch(jobs)
  }

  /**
   * Find a dispatched batch by ID
   */
  static async find(id: string): Promise<DispatchedBatch | null> {
    const record = await getBatchRecord(id)
    if (!record) return null

    return new DispatchedBatch(id)
  }

  /**
   * Get all batches
   */
  static async all(): Promise<DispatchedBatch[]> {
    const records = await getAllBatchRecords()
    return records.map(r => new DispatchedBatch(r.id))
  }

  /**
   * Prune finished batches older than the given hours
   */
  static async prune(olderThanHours: number = 24): Promise<number> {
    return pruneBatchRecords(olderThanHours)
  }
}

/**
 * Prune finished job batches older than `olderThanHours` hours (default 24h).
 * Convenience wrapper around `Batch.prune` for `buddy queue:prune-batches`.
 */
export async function pruneJobBatches(olderThanHours: number = 24): Promise<number> {
  return Batch.prune(olderThanHours)
}

// =============================================================================
// In-memory callback registry (callbacks can't be serialized to DB)
// =============================================================================

const MAX_CALLBACK_ENTRIES = 1000
const CALLBACK_TTL_MS = 24 * 60 * 60 * 1000

const batchCallbackRegistry = new ExpiringRegistry<BatchOptions>({ max: MAX_CALLBACK_ENTRIES, ttlMs: CALLBACK_TTL_MS })

function registerBatchCallbacks(batchId: string, options: BatchOptions): void {
  const hasCallbacks = (options.thenCallbacks?.length ?? 0) > 0
    || (options.catchCallbacks?.length ?? 0) > 0
    || (options.finallyCallbacks?.length ?? 0) > 0
    || (options.progressCallbacks?.length ?? 0) > 0
  if (hasCallbacks)
    batchCallbackRegistry.set(batchId, options)
}

export function getBatchCallbacks(batchId: string): BatchOptions | undefined {
  return batchCallbackRegistry.get(batchId)
}

function removeBatchCallbacks(batchId: string): void {
  batchCallbackRegistry.delete(batchId)
}

// =============================================================================
// Batch record storage (database/redis)
// =============================================================================

async function getBatchStoreDriver(): Promise<string> {
  try {
    const { queue: queueConfig } = await import('@stacksjs/config')
    const configured = (queueConfig as { batching?: { driver?: string } } | undefined)?.batching?.driver
    if (configured === 'redis' || configured === 'database')
      return configured
  }
  catch {
    // Config unavailable before bootstrap - fall back to queue driver.
  }

  return getQueueDriver()
}

async function resolveBatchRedisKeys(): Promise<{ prefix: string, index: string }> {
  try {
    const { queue: queueConfig } = await import('@stacksjs/config')
    const rawPrefix = (queueConfig as { batching?: { prefix?: string } } | undefined)?.batching?.prefix
      ?? (queueConfig as { connections?: { redis?: { prefix?: string } } } | undefined)?.connections?.redis?.prefix

    if (typeof rawPrefix === 'string' && rawPrefix.trim()) {
      const normalized = rawPrefix.trim().endsWith(':') ? rawPrefix.trim() : `${rawPrefix.trim()}:`
      return { prefix: `${normalized}batch:`, index: `${normalized}batches` }
    }
  }
  catch {
    // Fall back to default prefix.
  }

  return { prefix: REDIS_BATCH_PREFIX, index: REDIS_BATCH_INDEX }
}

type BatchStore = 'redis' | 'database'

/**
 * Drop what a rolled back transaction cannot take back itself. The members are
 * dispatched after the commit, so on a rollback they never are, and a record
 * in Redis would stay pending for good.
 */
function forgetBatchOnRollback(batchId: string, store: BatchStore): void {
  let committed = false
  if (!isInTransaction() || !enqueueAfterCommit(() => { committed = true }))
    return
  // Runs after the callback above on a commit, and alone on a rollback.
  enqueueAfterTransaction(async () => {
    if (committed) return

    removeBatchCallbacks(batchId)
    if (store === 'redis')
      await deleteBatchFromRedis(batchId)
  })
}

/** A database read or write that answers `empty` when `job_batches` was never migrated. */
async function ifBatchTableExists<T>(run: () => Promise<T>, empty: T): Promise<T> {
  try {
    return await run()
  }
  catch (error) {
    if (isMissingTableError(error))
      return empty

    throw error
  }
}

/**
 * The store that holds this batch, or null when neither does.
 *
 * A batch dispatched while Redis was unreachable is kept in the database, so
 * the configured store does not say where a given record is. Following the
 * configuration alone made such a batch unreadable once Redis was back, and
 * counting its jobs down created a hash with nothing else in it, which looked
 * finished: its `then` and `finally` never ran.
 *
 * Throws when Redis cannot be asked and the database does not have the record.
 * Writing to the database instead would change no row and report success.
 */
async function locateBatch(id: string): Promise<BatchStore | null> {
  if (await getBatchStoreDriver() !== 'redis')
    return 'database'

  let unreachable: { error: unknown } | undefined

  try {
    const { prefix } = await resolveBatchRedisKeys()
    if (await withBatchRedis(client => client.hget(`${prefix}${id}`, 'id')))
      return 'redis'
  }
  catch (error) {
    unreachable = { error }
  }

  if (await ifBatchTableExists(() => getBatchFromDatabase(id), null))
    return 'database'
  if (unreachable)
    throw unreachable.error

  return null
}

async function storeBatchRecord(record: BatchRecord): Promise<BatchStore> {
  if (await getBatchStoreDriver() !== 'redis') {
    await storeBatchInDatabase(record)
    return 'database'
  }

  try {
    await storeBatchInRedis(record)
    return 'redis'
  }
  catch (error) {
    try {
      await storeBatchInDatabase(record)
    }
    catch (fallbackError) {
      // The database is a stand-in here. The Redis error is the one to act on.
      log.error(`[Batch] The database could not stand in for Redis for batch ${record.id}:`, fallbackError)
      throw error
    }

    log.warn(`[Batch] Redis is unreachable, so batch ${record.id} is kept in the database: ${(error as Error)?.message}`)
    return 'database'
  }
}

async function getBatchRecord(id: string): Promise<BatchRecord | null> {
  const store = await locateBatch(id)
  if (!store) return null

  return store === 'redis' ? getBatchFromRedis(id) : getBatchFromDatabase(id)
}

async function getAllBatchRecords(): Promise<BatchRecord[]> {
  if (await getBatchStoreDriver() !== 'redis')
    return getAllBatchesFromDatabase()

  const stored = await getAllBatchesFromRedis()
  const stoodIn = await ifBatchTableExists(getAllBatchesFromDatabase, [])
  const known = new Set(stored.map(record => record.id))
  return [...stored, ...stoodIn.filter(record => !known.has(record.id))]
}

async function updateBatchRecord(id: string, updates: Partial<BatchRecord>): Promise<void> {
  const store = await locateBatch(id)
  if (store === 'redis')
    await updateBatchInRedis(id, updates)
  else if (store === 'database')
    await updateBatchInDatabase(id, updates)
}

/**
 * Add `delta` to a batch's `total_jobs` and `pending_jobs`, atomically.
 *
 * `DispatchedBatch.add` used to read the record, add in JavaScript, and write
 * the absolute result back. Two callers adding to the same in-flight batch at
 * the same instant both read total=N and both wrote total=N+their own count,
 * so one add vanished: the batch then reported fewer jobs than it was actually
 * running and `pending_jobs` could never reach zero, leaving the terminal
 * `then`/`finally` callbacks unfired (stacksjs/stacks#2282 item 3).
 *
 * That is the same race `recordBatchJobCompletion` was given an atomic
 * decrement for; this is the other half of it, on the way in.
 *
 * Both drivers can do this without a read. Postgres/MySQL/SQLite take
 * `column + n` in the SET clause, and Redis has `HINCRBY` on the hash the
 * batch is stored as.
 *
 * Returns whether the increment was applied. On the database path the
 * cancelled/finished guard is part of the same statement, so a batch cancelled
 * between `add`'s precondition read and this write refuses the add instead of
 * growing a batch nothing will ever drain. `add` checks those columns first as
 * well; that check is the fast path and a clear error message, this one closes
 * the window between the two.
 */
async function incrementBatchCounters(id: string, delta: number): Promise<boolean> {
  if (delta === 0)
    return true

  const store = await locateBatch(id)
  if (!store)
    return false

  if (store === 'redis') {
    const { prefix } = await resolveBatchRedisKeys()
    await withBatchRedis(async (client) => {
      const key = `${prefix}${id}`
      await client.hincrby(key, 'total_jobs', delta)
      await client.hincrby(key, 'pending_jobs', delta)
    })
    // Redis has no conditional-increment equivalent here: the two HINCRBYs
    // are individually atomic but are not a pair, and the cancel flag lives
    // in the same hash. `add`'s precondition read is the guard on this path.
    return true
  }

  const { db, sql } = await import('@stacksjs/database/runtime')

  // `.whereNull(...)`, not `.where(col, 'is', null)` — the latter binds the
  // null as a parameter and emits `cancelled_at is $n`, which Postgres rejects
  // outright (42601). That is how a guard was silently lost once already, in
  // stacksjs/stacks#2215.
  const result = await db
    .updateTable('job_batches')
    .set(batchCounterIncrements(sql, delta))
    .where('id', '=', id)
    .whereNull('cancelled_at')
    .whereNull('finished_at')
    .executeTakeFirst()

  return updatedRowCount(result) > 0
}

/**
 * The SET payload that adds `delta` to both batch counters.
 *
 * Split out from {@link incrementBatchCounters} purely so the shape is
 * assertable. The thing worth testing is that these are RELATIVE expressions
 * evaluated by the database rather than absolute numbers this process worked
 * out, and checking that through the real call would mean mocking
 * `@stacksjs/database`. `mock.module` is process-global and bun runs a
 * package's test files in one process, so mocking a module this widely used
 * takes out every other test in the package (it dropped the queue suite from
 * 299 passing to 202 when tried).
 */
export function batchCounterIncrements<TExpression>(
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => TExpression,
  delta: number,
): { total_jobs: TExpression, pending_jobs: TExpression } {
  return {
    total_jobs: sql`total_jobs + ${delta}`,
    pending_jobs: sql`pending_jobs + ${delta}`,
  }
}

async function deleteBatchRecord(id: string): Promise<void> {
  const store = await locateBatch(id)
  if (store === 'redis')
    await deleteBatchFromRedis(id)
  else if (store === 'database')
    await deleteBatchFromDatabase(id)
}

async function pruneBatchRecords(olderThanHours: number): Promise<number> {
  if (await getBatchStoreDriver() !== 'redis')
    return pruneBatchesFromDatabase(olderThanHours)

  return await pruneBatchesFromRedis(olderThanHours)
    + await ifBatchTableExists(() => pruneBatchesFromDatabase(olderThanHours), 0)
}

// =============================================================================
// Database storage implementation
// =============================================================================

/** True when the record carries at least one persistent terminal handler. */
function hasPersistentHandlers(record: BatchRecord): boolean {
  return !!(record.then_handler || record.catch_handler || record.finally_handler)
}

async function storeBatchInDatabase(record: BatchRecord): Promise<void> {
  const { db } = await import('@stacksjs/database/runtime')

  const columns = {
    id: record.id,
    name: record.name,
    total_jobs: record.total_jobs,
    pending_jobs: record.pending_jobs,
    failed_jobs: record.failed_jobs,
    failed_job_ids: record.failed_job_ids,
    options: record.options,
    cancelled_at: record.cancelled_at,
    created_at: record.created_at,
    finished_at: record.finished_at,
  }

  // No handlers registered — insert the shape every schema version has.
  // `job_batches` is created with `CREATE TABLE IF NOT EXISTS` and there is
  // no ALTER path, so a table created before #1883 added the handler columns
  // never gains them; naming them unconditionally would break those apps.
  if (!hasPersistentHandlers(record)) {
    await db.insertInto('job_batches').values(columns).execute()
    return
  }

  try {
    await db
      .insertInto('job_batches')
      .values({
        ...columns,
        then_handler: record.then_handler ?? null,
        catch_handler: record.catch_handler ?? null,
        finally_handler: record.finally_handler ?? null,
      })
      .execute()
  }
  catch (error) {
    // Pre-#1883 schema: keep the batch itself working, but say plainly that
    // the terminal handlers will not survive a worker restart until the
    // table is recreated — silently dropping them is what made this feature
    // look implemented when it was not.
    log.warn(
      `[Batch] Could not persist terminal handlers for batch ${record.id}: ${(error as Error)?.message}. `
      + 'The job_batches table predates the then_handler/catch_handler/finally_handler columns; '
      + 'recreate it to enable handlers that survive a worker restart.',
    )
    await db.insertInto('job_batches').values(columns).execute()
  }
}

async function getBatchFromDatabase(id: string): Promise<BatchRecord | null> {
  const { db } = await import('@stacksjs/database/runtime')

  const result = await db
    .selectFrom('job_batches')
    .where('id', '=', id)
    .selectAll()
    .executeTakeFirst()

  return (result as BatchRecord | undefined) || null
}

async function getAllBatchesFromDatabase(): Promise<BatchRecord[]> {
  const { db } = await import('@stacksjs/database/runtime')

  const results = await db
    .selectFrom('job_batches')
    .selectAll()
    .orderBy('created_at', 'desc')
    .execute()

  return results as unknown as BatchRecord[]
}

async function updateBatchInDatabase(id: string, updates: Partial<BatchRecord>): Promise<void> {
  const { db } = await import('@stacksjs/database/runtime')

  await db
    .updateTable('job_batches')
    .set(updates)
    .where('id', '=', id)
    .execute()
}

async function deleteBatchFromDatabase(id: string): Promise<void> {
  const { db } = await import('@stacksjs/database/runtime')

  await db
    .deleteFrom('job_batches')
    .where('id', '=', id)
    .execute()
}

async function cancelBatchInDatabase(id: string): Promise<boolean> {
  const { db } = await import('@stacksjs/database/runtime')
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ')
  const result = await db
    .updateTable('job_batches')
    .set({
      cancelled_at: now,
      finished_at: now,
    })
    .where('id', '=', id)
    .whereNull('cancelled_at')
    .whereNull('finished_at')
    .executeTakeFirst()
  return updatedRowCount(result) > 0
}

async function pruneBatchesFromDatabase(olderThanHours: number): Promise<number> {
  const { db } = await import('@stacksjs/database/runtime')
  const cutoff = new Date(Date.now() - olderThanHours * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ')

  const result = await db
    .deleteFrom('job_batches')
    .whereNotNull('finished_at')
    .where('finished_at', '<', cutoff)
    .executeTakeFirst()

  return Number((result)?.numDeletedRows ?? 0)
}

// =============================================================================
// Redis storage implementation
// =============================================================================

const REDIS_BATCH_PREFIX = 'stacks:batch:'
const REDIS_BATCH_INDEX = 'stacks:batches'

// The redis-helper functions below all read `queueConfig?.connections?.redis`
// (and sometimes its nested `.redis`) directly off the typed config. The
// previous pattern was `(queueConfig)?.connections?.redis?.redis`
// which escaped every type check — stacksjs/stacks#1875 T-6 swept all such
// casts so a future config-shape rename surfaces here at the type level
// instead of crashing the redis path at runtime.

async function getRedisClient() {
  const { sharedRedisQueue } = await import('./drivers/redis')
  const { queue: queueConfig } = await import('@stacksjs/config')
  const redisConfig = queueConfig?.connections?.redis
  if (!redisConfig) throw new Error('Redis queue connection is not configured')
  // A dedicated queue for batch management, opened once per process.
  return sharedRedisQueue('__batches__', redisConfig as Parameters<typeof sharedRedisQueue>[1])
}

/**
 * Build the batch store's Redis URL from the queue config.
 *
 * The previous builder dropped `password` and `db`, so an authenticated Redis
 * failed to connect and every batch write silently fell back to the database
 * store. Credentials are URL-encoded because Redis passwords routinely carry
 * `@`, `:` and `/`.
 */
async function batchRedisUrl(): Promise<string> {
  const { queue: queueConfig } = await import('@stacksjs/config')
  const redisConfig = queueConfig?.connections?.redis?.redis as {
    url?: string
    host?: string
    port?: number
    username?: string
    password?: string
    db?: number
    tls?: boolean | Record<string, unknown>
  } | undefined
  if (redisConfig?.url)
    return redisConfig.url

  const scheme = redisConfig?.tls ? 'rediss' : 'redis'
  let auth = ''
  if (redisConfig?.username && redisConfig?.password)
    auth = `${encodeURIComponent(redisConfig.username)}:${encodeURIComponent(redisConfig.password)}@`
  else if (redisConfig?.username)
    auth = `${encodeURIComponent(redisConfig.username)}@`
  else if (redisConfig?.password)
    auth = `:${encodeURIComponent(redisConfig.password)}@`
  const db = redisConfig?.db ? `/${redisConfig.db}` : ''

  return `${scheme}://${auth}${redisConfig?.host || 'localhost'}:${redisConfig?.port || 6379}${db}`
}

const batchRedisClients = new Map<string, Promise<RedisClient>>()

/**
 * Reuse a shared Bun RedisClient per resolved URL so batch bookkeeping doesn't
 * open and tear down a TCP socket on every read/write. Evicts on connection
 * failure so the next call transparently reconnects.
 */
async function getSharedBatchRedis(): Promise<{ url: string, client: RedisClient }> {
  const url = await batchRedisUrl()
  let pending = batchRedisClients.get(url)

  if (!pending) {
    pending = (async () => {
      const client = new RedisClient(url)
      await client.connect()
      return client
    })().catch((err) => {
      batchRedisClients.delete(url)
      throw err
    })

    batchRedisClients.set(url, pending)
  }

  const client = await pending
  return { url, client }
}

function evictSharedBatchRedis(url: string, client?: RedisClient): void {
  batchRedisClients.delete(url)

  if (client) {
    try {
      client.close()
    }
    catch { /* already closed */ }
  }
}

/**
 * Encode a {@link BatchRecord} as a `stacks:batch:*` hash.
 *
 * A Redis hash holds only strings, so every nullable field uses the empty
 * string as its absent marker — {@link batchRecordFromHash} is the exact
 * inverse. The handler fields are written unconditionally: unlike the
 * database store there is no schema to migrate, so a hash always carries the
 * full record shape.
 */
export function batchRecordToHash(record: BatchRecord): Record<string, string> {
  return {
    id: record.id,
    name: record.name,
    total_jobs: String(record.total_jobs),
    pending_jobs: String(record.pending_jobs),
    failed_jobs: String(record.failed_jobs),
    failed_job_ids: record.failed_job_ids,
    options: record.options,
    cancelled_at: record.cancelled_at || '',
    created_at: record.created_at,
    finished_at: record.finished_at || '',
    then_handler: record.then_handler || '',
    catch_handler: record.catch_handler || '',
    finally_handler: record.finally_handler || '',
  }
}

async function withBatchRedis<T>(fn: (client: RedisClient) => Promise<T>): Promise<T> {
  const { url, client } = await getSharedBatchRedis()

  try {
    return await fn(client)
  }
  catch (err) {
    evictSharedBatchRedis(url, client)
    throw err
  }
}

async function storeBatchInRedis(record: BatchRecord): Promise<void> {
  const { prefix, index } = await resolveBatchRedisKeys()
  await withBatchRedis(async (client) => {
    // The index first: an id in it with no hash is skipped, while a hash left
    // behind by a failure here would be a second copy of the record.
    await client.sadd(index, record.id)
    await client.hset(`${prefix}${record.id}`, batchRecordToHash(record))
  })
}

/**
 * Decode a `stacks:batch:*` hash into a {@link BatchRecord}.
 *
 * Every field is read defensively: Redis hashes are schemaless, so a row
 * written by an older release (or half-written by a crashed worker) can be
 * missing keys the current record type requires. A hash without an `id` is
 * treated as absent rather than yielding a half-built record.
 */
export function batchRecordFromHash(data: Record<string, string> | null): BatchRecord | null {
  if (!data?.id)
    return null

  return {
    id: data.id,
    name: data.name ?? '',
    total_jobs: Number(data.total_jobs),
    pending_jobs: Number(data.pending_jobs),
    failed_jobs: Number(data.failed_jobs),
    failed_job_ids: data.failed_job_ids ?? '',
    options: data.options ?? '',
    cancelled_at: data.cancelled_at || null,
    created_at: data.created_at ?? '',
    finished_at: data.finished_at || null,
    then_handler: data.then_handler || null,
    catch_handler: data.catch_handler || null,
    finally_handler: data.finally_handler || null,
  }
}

async function getBatchFromRedis(id: string): Promise<BatchRecord | null> {
  const { prefix } = await resolveBatchRedisKeys()
  return batchRecordFromHash(await withBatchRedis(client => client.hgetall(`${prefix}${id}`)))
}

async function getAllBatchesFromRedis(): Promise<BatchRecord[]> {
  const { prefix, index } = await resolveBatchRedisKeys()
  return await withBatchRedis(async (client) => {
    const ids = await client.smembers(index)
    const batches: BatchRecord[] = []

    for (const id of ids) {
      const record = batchRecordFromHash(await client.hgetall(`${prefix}${id}`))
      if (record)
        batches.push(record)
    }

    return batches
  })
}

async function updateBatchInRedis(id: string, updates: Partial<BatchRecord>): Promise<void> {
  const { prefix } = await resolveBatchRedisKeys()
  const hashUpdates: Record<string, string> = {}
  for (const [k, v] of Object.entries(updates))
    hashUpdates[k] = v === null ? '' : String(v)
  await withBatchRedis(client => client.hset(`${prefix}${id}`, hashUpdates))
}

async function decrementBatchInRedis(id: string, failed: boolean, allowFailures: boolean): Promise<boolean> {
  const { prefix } = await resolveBatchRedisKeys()
  return await withBatchRedis(async (client) => {
    const key = `${prefix}${id}`
    const decrementedPending = await client.hincrby(key, 'pending_jobs', -1)
    const pending = Math.max(decrementedPending, 0)
    if (decrementedPending < 0)
      await client.hset(key, { pending_jobs: '0' })
    if (failed)
      await client.hincrby(key, 'failed_jobs', 1)

    const data = await client.hgetall(key)
    const shouldFinish = !data.finished_at && !data.cancelled_at && (!failed || allowFailures ? pending === 0 : true)
    const finishedAt = new Date().toISOString().slice(0, 19).replace('T', ' ')
    // `finished_at` is stored as an empty string for unfinished hashes, so it
    // cannot itself be used with HSETNX as the terminal claim field. Both
    // completion and cancellation race for `terminal_claimed` so `finally` runs
    // at most once.
    const completed = shouldFinish && await client.hsetnx(key, 'terminal_claimed', '1')
    if (completed)
      await client.hset(key, { finished_at: finishedAt })
    if (completed && failed && !allowFailures)
      await client.hset(key, { cancelled_at: finishedAt })
    return completed
  })
}

async function deleteBatchFromRedis(id: string): Promise<void> {
  const { prefix, index } = await resolveBatchRedisKeys()
  await withBatchRedis(async (client) => {
    await client.del(`${prefix}${id}`)
    await client.srem(index, id)
  })
}

async function cancelBatchInRedis(id: string): Promise<boolean> {
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ')
  const { prefix } = await resolveBatchRedisKeys()
  return await withBatchRedis(async (client) => {
    const key = `${prefix}${id}`
    const data = await client.hgetall(key)
    if (data.finished_at || data.cancelled_at)
      return false
    // Share `terminal_claimed` with `decrementBatchInRedis` so concurrent
    // cancel vs completion cannot both claim terminal execution and run
    // persistent `finally` handlers twice.
    const claimed = await client.hsetnx(key, 'terminal_claimed', '1')
    if (!claimed)
      return false

    await client.hset(key, {
      cancelled_at: now,
      finished_at: now,
    })
    return true
  })
}

async function pruneBatchesFromRedis(olderThanHours: number): Promise<number> {
  const cutoff = Date.now() - olderThanHours * 60 * 60 * 1000
  let pruned = 0

  for (const batch of await getAllBatchesFromRedis()) {
    if (batch.finished_at) {
      const iso = batch.finished_at.includes('T')
        ? (batch.finished_at.endsWith('Z') ? batch.finished_at : `${batch.finished_at}Z`)
        : `${batch.finished_at.replace(' ', 'T')}Z`
      const finishedTime = new Date(iso).getTime()

      if (Number.isFinite(finishedTime) && finishedTime < cutoff) {
        await deleteBatchFromRedis(batch.id)
        pruned++
      }
    }
  }

  return pruned
}

// =============================================================================
// Persistent handler firing (stacksjs/stacks#1883)
// =============================================================================

/**
 * Parse a JSON-serialized `PersistentBatchHandler` out of a batch
 * row. Tolerates malformed JSON (logs once and returns null) so a
 * legacy row with bad data doesn't crash the completion path.
 */
function parsePersistentHandler(raw: string | null | undefined): PersistentBatchHandler | null {
  if (!raw) return null

  try {
    const parsed = JSON.parse(raw)
    if (parsed && (parsed.kind === 'job' || parsed.kind === 'module'))
      return parsed as PersistentBatchHandler

    log.warn(`[Batch] handler JSON has unknown kind '${(parsed as { kind?: unknown })?.kind}' - skipping`)
    return null
  }
  catch (err) {
    log.warn(`[Batch] failed to parse persistent handler: ${(err as Error).message}`)
    return null
  }
}

/**
 * Fire a persistent batch handler. Two shapes supported:
 *
 *   - `kind: 'job'`    — dispatches a queued job. Idempotent through
 *                        the standard queue idempotency path if the
 *                        caller also passed an idempotency key.
 *   - `kind: 'module'` — imports the named module and invokes the
 *                        named export. Synchronous-or-async function
 *                        signature `(payload, batchId): unknown`.
 *
 * Errors are caught and logged — the batch already finished, and
 * throwing here would corrupt the calling worker's view of completion.
 */
function resolveSafePersistentModule(specifier: string): string | null {
  if (!specifier || typeof specifier !== 'string')
    return null
  if (specifier.includes('\0') || specifier.includes('\\'))
    return null
  // Refuse URL schemes (data:, file:, http:, node:, bun:) and parent traversal.
  if (/^[a-z][a-z0-9+.-]*:/i.test(specifier))
    return null

  const segments = specifier.split('/')
  if (segments.includes('..'))
    return null

  const root = resolve(process.cwd())
  const resolved = isAbsolute(specifier)
    ? resolve(specifier)
    : resolve(root, specifier)
  if (resolved !== root && !resolved.startsWith(`${root}${sep}`))
    return null

  return resolved
}

async function firePersistentHandler(
  handler: PersistentBatchHandler,
  batchId: string,
): Promise<void> {
  try {
    if (handler.kind === 'job') {
      const { Jobs } = await import('./job')
      // `handler.name` came out of the batch row, so it is a string the
      // compiler cannot check against the jobs on disk. Unresolvable names are
      // reported by the worker, which is the only place that can know.
      await Jobs.dispatch(handler.name as JobName, batchTerminalPayload(handler.payload, batchId))
      return
    }

    // kind === 'module' — import + invoke. The user's handler signature
    // is `(payload, batchId): unknown`. We swallow the return value.
    const moduleSpec = resolveSafePersistentModule(handler.module)

    if (!moduleSpec) {
      log.warn(`[Batch] refused unsafe persistent handler module specifier: ${handler.module}`)
      return
    }

    if (!handler.export || handler.export === '__proto__' || handler.export === 'constructor' || handler.export === 'prototype') {
      log.warn(`[Batch] refused unsafe persistent handler export name: ${handler.export}`)
      return
    }

    const mod = await import(moduleSpec).catch((err) => {
      log.warn(`[Batch] persistent handler module not found: ${handler.module} (${(err as Error).message})`)
      return null
    })

    if (!mod) return

    const fn = Object.hasOwn(mod, handler.export) ? (mod as Record<string, unknown>)[handler.export] : undefined

    if (typeof fn !== 'function') {
      log.warn(`[Batch] persistent handler export '${handler.export}' is not a function on ${handler.module}`)
      return
    }

    await (fn as (payload: unknown, batchId: string) => unknown)(handler.payload, batchId)
  }
  catch (err) {
    log.error(`[Batch] persistent handler threw for batch ${batchId}:`, err)
  }
}

// =============================================================================
// Batch job lifecycle hooks (called from the worker)
// =============================================================================

/**
 * Record that a job in a batch completed successfully.
 * Called by the worker after a batch job finishes.
 *
 * Uses an atomic decrement on the database so two concurrent workers
 * finishing batch jobs at the same instant don't both read pending=N
 * and both write pending=N-1 — that race used to leave the counter
 * stuck above zero and the batch's `then`/`finally` callbacks never
 * fired. Falls back to read-modify-write (with a debug log) when the
 * driver doesn't expose atomic SQL.
 */
export async function recordBatchJobCompletion(batchId: string): Promise<void> {
  const store = await locateBatch(batchId)
  let completed = false

  if (store === 'redis') {
    completed = await decrementBatchInRedis(batchId, false, false)
  }
  else if (store === 'database') {
  const { db, sql } = await import('@stacksjs/database/runtime')

  // Step 1: atomic decrement. ANSI CASE clamps at 0 across SQLite, Postgres,
  // and MySQL (SQLite does not implement GREATEST()).
  await db
    .updateTable('job_batches')
    .set({ pending_jobs: sql`CASE WHEN pending_jobs > 0 THEN pending_jobs - 1 ELSE 0 END` })
    .where('id', '=', batchId)
    .where('pending_jobs', '>', 0)
    .execute()

  // Step 2: conditional "complete this batch" — sets finished_at only
  // for the FIRST observer that sees pending_jobs hit zero. The
  // `finished_at IS NULL` guard means exactly one worker wins, so
  // terminal `then`/`finally` callbacks fire exactly once across the
  // pool. Previously this branch read-then-wrote in a second step
  // that re-introduced the race the atomic decrement was added to
  // fix. (stacksjs/stacks#1872 Q-7.)
  const finishedAt = new Date().toISOString().slice(0, 19).replace('T', ' ')
  const completeResult = await db
    .updateTable('job_batches')
    .set({ finished_at: finishedAt })
    .where('id', '=', batchId)
    .where('pending_jobs', '=', 0)
    .whereNull('finished_at')
    .executeTakeFirst()
  completed = updatedRowCount(completeResult) > 0
  }

  // Progress callbacks fire on EVERY observed job completion. The
  // callback map is in-process; each worker fires its own copy
  // (intentional — "saw a job complete" is per-observer).
  const callbacks = getBatchCallbacks(batchId)
  const dispatched = new DispatchedBatch(batchId)

  if (callbacks) {
    for (const cb of callbacks.progressCallbacks) {
      try {
        await cb(dispatched)
      }
      catch (e) {
        log.error(`[Batch] Error in progress callback for batch ${batchId}:`, e)
      }
    }
  }

  // Terminal callbacks fire only for the worker that won step 2.
  if (completed) {
    try {
      const { emitQueueEvent } = await import('./events')
      await emitQueueEvent('batch:completed', { jobId: batchId })
    }
    catch {
      // Events are optional
    }

    // Read the fresh record once and use it for BOTH the
    // in-memory callback gating AND the persistent-handler dispatch.
    // The persistent path is independent of `callbacks` because the
    // dispatching worker may have died — the in-memory registry can
    // be empty here but the persistent handler columns still tell
    // us what to fire (stacksjs/stacks#1883).
    const freshRecord = await getBatchRecord(batchId)

    if (!freshRecord) {
      removeBatchCallbacks(batchId)
      log.info(`[Batch] Batch ${batchId} finished (record vanished)`)
      return
    }

    const opts = JSON.parse(freshRecord.options || '{}')
    const hasFailed = (freshRecord.failed_jobs || 0) > 0
    const succeeded = !hasFailed || opts.allowFailures

    if (callbacks) {
      if (succeeded) {
        for (const cb of callbacks.thenCallbacks) {
          try {
            await cb(dispatched)
          }
          catch (e) {
            log.error(`[Batch] Error in then callback for batch ${batchId}:`, e)
          }
        }
      }

      for (const cb of callbacks.finallyCallbacks) {
        try {
          await cb(dispatched)
        }
        catch (e) {
          log.error(`[Batch] Error in finally callback for batch ${batchId}:`, e)
        }
      }

      // Clean up in-memory callbacks
      removeBatchCallbacks(batchId)
    }

    // Persistent handlers (stacksjs/stacks#1883). Fired AFTER any
    // in-memory callbacks so both mechanisms run for batches that
    // registered both. Independent of `callbacks` — survives a
    // worker restart between dispatch and completion.
    if (succeeded) {
      const thenHandler = parsePersistentHandler(freshRecord.then_handler)
      if (thenHandler) await firePersistentHandler(thenHandler, batchId)
    }
    else {
      const catchHandler = parsePersistentHandler(freshRecord.catch_handler)
      if (catchHandler) await firePersistentHandler(catchHandler, batchId)
    }

    const finallyHandler = parsePersistentHandler(freshRecord.finally_handler)
    if (finallyHandler) await firePersistentHandler(finallyHandler, batchId)

    log.info(`[Batch] Batch ${batchId} finished`)
  }
}

/**
 * Record that a job in a batch failed.
 * Called by the worker when a batch job fails its final attempt.
 */
export async function recordBatchJobFailure(batchId: string, jobId: string, error: Error): Promise<void> {
  const record = await getBatchRecord(batchId)
  if (!record) return

  const opts = JSON.parse(record.options || '{}')
  const dispatched = new DispatchedBatch(batchId)
  const callbacks = getBatchCallbacks(batchId)

  let completed = false

  if (await locateBatch(batchId) === 'redis') {
    completed = await decrementBatchInRedis(batchId, true, !!opts.allowFailures)
    const fresh = await getBatchRecord(batchId)

    if (fresh) {
      let failedIds: string[] = []

      try {
        failedIds = JSON.parse(fresh.failed_job_ids || '[]')
      }
      catch {
        failedIds = []
      }

      failedIds.push(jobId)
      await updateBatchInRedis(batchId, { failed_job_ids: JSON.stringify(failedIds) })
    }

    if (callbacks) {
      for (const cb of callbacks.catchCallbacks) {
        try {
          await cb(dispatched, error)
        }
        catch (e) {
          log.error(`[Batch] Error in catch callback for batch ${batchId}:`, e)
        }
      }
    }
  }
  else {
  const { db, sql } = await import('@stacksjs/database/runtime')

  // Step 1: atomic decrement pending + increment failed. This path used to
  // read pending_jobs and write back an ABSOLUTE value, which clobbered a
  // concurrent completion's atomic decrement (lost update → the batch could
  // strand with pending_jobs > 0 and never finalize, so terminal callbacks
  // never fired). Mirror the atomic completion path (#1872 Q-7).
  // (stacksjs/stacks#1957)
  await db
    .updateTable('job_batches')
    .set({
      pending_jobs: sql`CASE WHEN pending_jobs > 0 THEN pending_jobs - 1 ELSE 0 END`,
      failed_jobs: sql`failed_jobs + 1`,
    })
    .where('id', '=', batchId)
    .where('pending_jobs', '>', 0)
    .execute()

  // Best-effort append of the failed job id (diagnostic JSON list). This read-
  // modify-write can lose an id under heavy concurrency, but the correctness-
  // critical counters above are atomic and the id list is only for triage, so
  // we accept the minor race rather than a schema change.
  try {
    const fresh = await getBatchRecord(batchId)

    if (fresh) {
      let failedIds: string[] = []

      try {
        failedIds = JSON.parse(fresh.failed_job_ids || '[]')
      }
      catch {
        failedIds = []
      }

      failedIds.push(jobId)
      await updateBatchRecord(batchId, { failed_job_ids: JSON.stringify(failedIds) })
    }
  }
  catch {
    // diagnostic-only field
  }

  // Per-failure `catch` callbacks fire on every observed failure (analogous to
  // the completion path's per-observe progress callbacks).
  if (callbacks) {
    for (const cb of callbacks.catchCallbacks) {
      try {
        await cb(dispatched, error)
      }
      catch (e) {
        log.error(`[Batch] Error in catch callback for batch ${batchId}:`, e)
      }
    }
  }

  // Step 2: atomic finalize — the `finished_at IS NULL` guard means exactly
  // one worker wins, so terminal callbacks fire exactly once.
  //  - allowFailures=false: cancel on the FIRST failure (no pending guard).
  //  - allowFailures=true : finish only when pending hits 0, sharing the same
  //    guard as the completion path so completion-or-failure (whichever sees
  //    0 first) finalizes exactly once.
  const finishedAt = new Date().toISOString().slice(0, 19).replace('T', ' ')
  let finalize = db
    .updateTable('job_batches')
    .set(opts.allowFailures
      ? { finished_at: finishedAt }
      : { finished_at: finishedAt, cancelled_at: finishedAt })
    .where('id', '=', batchId)
    .whereNull('finished_at')
  if (opts.allowFailures)
    finalize = finalize.where('pending_jobs', '=', 0)
  const finalizeResult = await finalize.executeTakeFirst()
  completed = updatedRowCount(finalizeResult) > 0
  }

  if (!completed)
    return

  // Terminal winner: fire terminal in-memory callbacks + persistent handlers,
  // mirroring recordBatchJobCompletion. This also closes the gap where a
  // failure-terminated batch never fired its persistent (#1883) handlers.
  // `succeeded` is always false-by-failure unless failures are allowed.
  const succeeded = !!opts.allowFailures

  // Once, for how the batch ended, as recordBatchJobCompletion does. This used
  // to be raised for every failed member, and a batch that allows failures and
  // happened to end on one was never reported as completed.
  try {
    const { emitQueueEvent } = await import('./events')
    await (succeeded
      ? emitQueueEvent('batch:completed', { jobId: batchId })
      : emitQueueEvent('batch:failed', { jobId: batchId, error }))
  }
  catch {
    // Events are optional
  }

  if (callbacks) {
    if (succeeded) {
      for (const cb of callbacks.thenCallbacks) {
        try {
          await cb(dispatched)
        }
        catch (e) {
          log.error(`[Batch] Error in then callback for batch ${batchId}:`, e)
        }
      }
    }

    for (const cb of callbacks.finallyCallbacks) {
      try {
        await cb(dispatched)
      }
      catch (e) {
        log.error(`[Batch] Error in finally callback for batch ${batchId}:`, e)
      }
    }

    removeBatchCallbacks(batchId)
  }

  const freshRecord = await getBatchRecord(batchId)

  if (freshRecord) {
    if (succeeded) {
      const thenHandler = parsePersistentHandler(freshRecord.then_handler)
      if (thenHandler) await firePersistentHandler(thenHandler, batchId)
    }
    else {
      const catchHandler = parsePersistentHandler(freshRecord.catch_handler)
      if (catchHandler) await firePersistentHandler(catchHandler, batchId)
    }

    const finallyHandler = parsePersistentHandler(freshRecord.finally_handler)
    if (finallyHandler) await firePersistentHandler(finallyHandler, batchId)
  }

  log.info(`[Batch] Batch ${batchId} finished with failure(s)`)
}

/**
 * Check if a batch has been cancelled (used by worker to skip jobs)
 */
export async function isBatchCancelled(batchId: string): Promise<boolean> {
  // A record that is gone (pruned, or its store unreachable) says nothing about
  // the jobs. Reading it as "cancelled" made workers drop them unrun.
  try {
    const record = await getBatchRecord(batchId)
    return record?.cancelled_at != null
  }
  catch (error) {
    log.warn(`[Batch] Could not check whether batch ${batchId} was cancelled, so its job runs: ${(error as Error)?.message}`)
    return false
  }
}
