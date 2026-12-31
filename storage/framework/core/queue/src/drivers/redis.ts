/**
 * Redis Queue Driver
 *
 * This driver wraps bun-queue to provide a Redis-backed queue system
 * with support for distributed locks, horizontal scaling, rate limiting,
 * dead letter queues, and more.
 */

import type { Dispatchable, QueueOption, RedisConnectionConfig } from '@stacksjs/types'
import {
  Queue as BunQueue,
  type Job as BunJob,
  type Worker as BunWorker,
  batch,
  chain,
  dispatch,
  dispatchAfter,
  dispatchSync,
  getQueueManager,
  QueueManager,
  setQueueManager,
} from '@stacksjs/bun-queue'
import { log } from '@stacksjs/logging'
import { backoffConfigSchedule } from '../backoff'
import { raiseQueueError, raiseQueueEvent } from '../events'

// Re-export bun-queue types and utilities
export {
  batch,
  chain,
  dispatch,
  dispatchAfter,
  dispatchSync,
  getQueueManager,
  QueueManager,
  setQueueManager,
}

export type { BunJob }

interface BunJobOptions {
  delay?: number
  attempts?: number
  // bun-queue takes a per-attempt array of delays (ms). The object form is
  // kept only so the config-sourced `defaultJobOptions.backoff` still type-
  // checks; per-job dispatch passes the array through (see `add`).
  backoff?: number[] | { type: 'fixed' | 'exponential', delay: number }
  removeOnComplete?: boolean | number
  removeOnFail?: boolean | number
  priority?: number
  lifo?: boolean
  timeout?: number
  /** Stall threshold for this job in ms; bun-queue heartbeats it at a third of this. */
  lease?: number
  jobId?: string
  dependsOn?: string | string[]
  keepJobs?: boolean
  deadLetter?: boolean | RedisConnectionConfig['defaultDeadLetterOptions']
}

/** A backoff delay in seconds: the value when it is a usable number, 1 otherwise. */
export function backoffSeconds(value: unknown): number {
  const seconds = Number(value)
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : 1
}

/** How a running job goes back on the queue. See {@link RedisQueue.requeue}. */
export interface RequeueOptions<T> {
  /** Seconds before it runs again. */
  delaySeconds: number
  /** Tries it has used so far, over every time it was put back. */
  attemptsMade: number
  /** Tries it has in all. */
  maxAttempts: number
  data: T
}

/** The wait bun-queue puts before the next try, in ms, once `attemptsMade` have failed. */
export function backoffDelayMs(backoff: BunJobOptions['backoff'], attemptsMade: number): number {
  if (!backoff)
    return 0
  if (Array.isArray(backoff))
    return Number(backoff[Math.min(Math.max(attemptsMade - 1, 0), backoff.length - 1)]) || 0

  return backoff.type === 'exponential' ? backoff.delay * 2 ** Math.max(attemptsMade - 1, 0) : backoff.delay
}

/**
 * The backoff left once `used` of the tries it covers are gone. The copy put
 * back starts counting from zero, so its schedule has to start where the one
 * before it had got to.
 */
export function remainingBackoff(backoff: BunJobOptions['backoff'], used: number): BunJobOptions['backoff'] {
  if (used <= 0 || !backoff)
    return backoff
  if (Array.isArray(backoff))
    return backoff.length > 0 ? backoff.slice(Math.min(used, backoff.length - 1)) : backoff

  return backoff.type === 'exponential' ? { ...backoff, delay: backoff.delay * 2 ** used } : backoff
}

/**
 * Redis Queue Driver class
 */
export class RedisQueue<T = unknown> {
  private queue: BunQueue<T>
  private config: RedisConnectionConfig
  private isProcessing = false

  constructor(name: string, config: RedisConnectionConfig) {
    this.config = config

    // Create the bun-queue instance with config mapping
    this.queue = new BunQueue<T>(name, {
      driver: 'redis',
      prefix: config.prefix,
      redis: config.redis ? {
        url: config.redis.url || this.buildRedisUrl(config.redis),
      } : undefined,
      defaultJobOptions: config.defaultJobOptions ? {
        delay: config.defaultJobOptions.delay,
        attempts: config.defaultJobOptions.attempts,
        backoff: config.defaultJobOptions.backoff,
        removeOnComplete: config.defaultJobOptions.removeOnComplete,
        removeOnFail: config.defaultJobOptions.removeOnFail,
        priority: config.defaultJobOptions.priority,
        lifo: config.defaultJobOptions.lifo,
        timeout: config.defaultJobOptions.timeout,
        jobId: config.defaultJobOptions.jobId,
        dependsOn: config.defaultJobOptions.dependsOn,
        keepJobs: config.defaultJobOptions.keepJobs,
        deadLetter: config.defaultJobOptions.deadLetter,
      } : undefined,
      limiter: config.limiter,
      metrics: config.metrics,
      stalledJobCheckInterval: config.stalledJobCheckInterval,
      maxStalledJobRetries: config.maxStalledJobRetries,
      stalledThreshold: config.stalledThreshold,
      distributedLock: config.distributedLock,
      defaultDeadLetterOptions: config.defaultDeadLetterOptions,
      horizontalScaling: config.horizontalScaling,
      logLevel: config.logLevel,
    })

    // Whichever process' checker puts a stalled job back is the one to say so,
    // and only one of them does: bun-queue tells the queue it did it on.
    this.queue.events.on('jobStalled', (jobId: string) => {
      void raiseQueueEvent('job:stalled', { jobId: String(jobId), queueName: name })
    })
    this.queue.events.on('error', (error: Error) => { void raiseQueueError(name, error) })

    log.debug(`Redis queue "${name}" initialized`)
  }

  /**
   * Build Redis URL from config.
   *
   * URL-encodes the password so special characters (`@`, `:`, `/`, `?`)
   * don't break the URL parser. A password like `p@ss:w0rd!` previously
   * produced `redis://:p@ss:w0rd!@host:6379/0` which the parser
   * interpreted as host=`ss:w0rd!`, leaving the actual server
   * unreachable. Same goes for `host` (in case of IDN domains) and `db`
   * is forced to a non-negative integer.
   */
  private buildRedisUrl(redis: NonNullable<RedisConnectionConfig['redis']>): string {
    const scheme = (redis as { tls?: unknown }).tls ? 'rediss' : 'redis'
    const host = redis.host || 'localhost'
    const port = redis.port || 6379
    const username = (redis as { username?: string }).username
    const authSegment = username
      ? `${encodeURIComponent(username)}:${encodeURIComponent(redis.password ?? '')}@`
      : redis.password
        ? `:${encodeURIComponent(redis.password)}@`
        : ''
    const db = Number.isFinite(redis.db) && (redis.db as number) >= 0 ? redis.db : 0

    return `${scheme}://${authSegment}${host}:${port}/${db}`
  }

  /**
   * Add a job to the queue
   */
  async add(data: T, options?: QueueOption): Promise<BunJob<T>> {
    const jobOptions: BunJobOptions = {
      delay: options?.delay ? options.delay * 1000 : undefined, // Convert seconds to ms
      attempts: options?.maxTries,
      priority: options?.priority,
      timeout: options?.timeout ? options.timeout * 1000 : undefined,
      lease: options?.lease?.ttlSeconds ? options.lease.ttlSeconds * 1000 : undefined,
      // Pass the per-attempt backoff array straight through (bun-queue takes
      // `number[]` in ms), instead of collapsing it to a single fixed delay
      // (stacksjs/stacks#1984). Stacks backoff is in seconds → ms, matching the
      // delay/timeout conversions above.
      // A single number is a fixed delay, and needs the same seconds → ms
      // conversion and the driver's own `{ type, delay }` shape. It used to be
      // passed straight through: bun-queue takes `number[]` or `{ type, delay
      // }`, so a bare `60` was neither, and `new Job({ backoff: 60 })` - which
      // is how every job in the framework declares one - reached the driver as
      // a value it could not read, in the wrong unit besides.
      //
      // This was invisible because `QueueOption.backoff` was declared as the
      // DRIVER's type (`number[] | QueueBackoff`) while extending JobOptions,
      // whose backoff is Stacks' own `number | number[]` in seconds. The two
      // could not both be true, and an `@ts-ignore` on the interface is what
      // kept them from having to be.
      // A delay of 0 seconds is a setting - retry at once - not a gap, so it
      // stays 0 instead of becoming one second through `|| 1`. Only a value
      // that is not a usable number falls back.
      //
      // bun-queue knows two of `backoffConfig`'s strategies and neither its
      // maximum nor its jitter, so what is stored is the wait of every retry.
      backoff: options?.backoffConfig
        ? backoffConfigSchedule(options.backoffConfig, options.maxTries ?? 1)
        : Array.isArray(options?.backoff)
          ? options.backoff.map(s => backoffSeconds(s) * 1000)
          : typeof options?.backoff === 'number'
            ? { type: 'fixed' as const, delay: backoffSeconds(options.backoff) * 1000 }
            : undefined,
      deadLetter: this.deadLetterAfter(options?.maxTries),
    }

    return this.queue.add(data, jobOptions)
  }

  /**
   * bun-queue gives a job up for dead after `maxRetries` failures, 3 unless the
   * connection says otherwise, whatever its own tries are: `tries: 5` ended
   * after the third with its last two retries unused, and nothing recorded. A
   * job with more tries than that takes its own count along.
   */
  private deadLetterAfter(tries: number | undefined): BunJobOptions['deadLetter'] {
    const connection = this.config?.defaultDeadLetterOptions
    return connection?.enabled && tries !== undefined && tries > (connection.maxRetries || 3)
      ? { ...connection, maxRetries: tries }
      : undefined
  }

  /**
   * Put a job that is being handled back on the queue with the options it was
   * dispatched with. bun-queue has no release of its own: it completes or fails
   * a job when its handler ends, so what goes back is a copy.
   *
   * The options are bun-queue's own, already in milliseconds, so they are
   * passed as they are rather than through {@link add}. The id is not kept,
   * because the original still holds it, and neither are the dependencies,
   * which were met before the job ran.
   */
  async requeue(job: Pick<BunJob<T>, 'opts'>, options: RequeueOptions<T>): Promise<BunJob<T>> {
    const stored = (job.opts ?? {}) as BunJobOptions
    // `attemptsMade` counts from the first dispatch. The stored schedule begins
    // where this copy did, so only the tries made since are taken off it: a job
    // held back twice used to skip a delay each time without having run.
    const carried = Math.max(0, options.maxAttempts - Number(stored.attempts ?? 1))
    return this.queue.add(options.data, {
      ...stored,
      delay: Math.max(0, Math.round(options.delaySeconds * 1000)) || undefined,
      attempts: Math.max(1, options.maxAttempts - options.attemptsMade),
      backoff: remainingBackoff(stored.backoff, options.attemptsMade - carried),
      jobId: undefined,
      dependsOn: undefined,
    })
  }

  /**
   * Process jobs with a handler
   */
  process(concurrency: number, handler: (job: BunJob<T>) => Promise<unknown>): void {
    if (this.isProcessing) {
      log.warn('Queue is already processing')
      return
    }

    this.isProcessing = true
    this.queue.process(concurrency, handler)
    log.info(`Started processing queue with concurrency ${concurrency}`)
  }

  /**
   * Get a job by ID
   */
  async getJob(jobId: string): Promise<BunJob<T> | null> {
    return this.queue.getJob(jobId)
  }

  /**
   * Get jobs by status
   */
  async getJobs(status: 'waiting' | 'active' | 'completed' | 'failed' | 'delayed'): Promise<BunJob<T>[]> {
    return this.queue.getJobs(status)
  }

  /**
   * Get job counts by status
   */
  async getJobCounts(): Promise<Record<string, number>> {
    return this.queue.getJobCounts()
  }

  /**
   * Remove a job
   */
  async removeJob(jobId: string): Promise<void> {
    return this.queue.removeJob(jobId)
  }

  /**
   * Stop taking jobs in this process, and only here; a job being handled
   * finishes. For a queue Stacks has paused in its database (`pauseQueue()`,
   * the circuit breaker), as opposed to {@link pause}. bun-queue cannot hold a
   * worker without ending it, which waits for its jobs and then aborts them, so
   * its polling is halted as `stop()` halts it, and `start()` carries on.
   */
  holdWorker(): void {
    const worker = this.bunWorker()
    if (!worker?.running)
      return

    worker.running = false

    if (worker.timer)
      clearTimeout(worker.timer)

    worker.timer = null
  }

  /** Take jobs again after {@link holdWorker}. */
  releaseWorker(): void {
    this.bunWorker()?.start()
  }

  /** The poller behind `process()`, which starts late with horizontal scaling. */
  private bunWorker(): Pick<BunWorker, 'running' | 'timer' | 'start'> | null | undefined {
    return (this.queue as unknown as { worker?: BunWorker | null }).worker
  }

  /**
   * Pause the queue in Redis, for every process that polls it, until
   * {@link resume}. This is bun-queue's own pause: it has no end time, the
   * dashboard does not show it, and `resumeQueue()` does not lift it.
   */
  async pause(): Promise<void> {
    await this.queue.pause()
    await raiseQueueEvent('queue:paused', { queueName: this.queue.name })
  }

  /**
   * Lift {@link pause}. A queue that `pauseQueue()` or the circuit breaker
   * paused as well stays paused until that ends.
   */
  async resume(): Promise<void> {
    await this.queue.resume()
    await raiseQueueEvent('queue:resumed', { queueName: this.queue.name })
  }

  /**
   * Empty the queue
   */
  async empty(): Promise<void> {
    return this.queue.empty()
  }

  /**
   * Close the queue
   */
  async close(): Promise<void> {
    this.isProcessing = false
    return this.queue.close()
  }

  /**
   * Get queue metrics
   */
  async getMetrics(): ReturnType<BunQueue<T>['getMetrics']> {
    return this.queue.getMetrics()
  }

  /**
   * Check if queue is healthy
   */
  async ping(): Promise<boolean> {
    return this.queue.ping()
  }

  /**
   * Schedule a cron job
   */
  async scheduleCron(options: {
    cron: string
    data: T
    tz?: string
    name?: string
  }): Promise<string> {
    // bun-queue names these `cronExpression`/`timezone`/`jobId`. Passing our
    // own field names straight through left `cronExpression` undefined, which
    // threw `Invalid cron expression: undefined` on every call.
    return this.queue.scheduleCron({
      cronExpression: options.cron,
      data: options.data,
      timezone: options.tz,
      jobId: options.name,
    })
  }

  /**
   * Unschedule a cron job
   */
  async unscheduleCron(jobId: string): Promise<boolean> {
    return this.queue.unscheduleCron(jobId)
  }

  /**
   * Get dead letter queue jobs
   */
  async getDeadLetterJobs(): Promise<BunJob<T>[]> {
    return this.queue.getDeadLetterJobs()
  }

  /**
   * Republish a job from the dead letter queue
   */
  async republishDeadLetterJob(jobId: string): Promise<BunJob<T> | null> {
    return this.queue.republishDeadLetterJob(jobId)
  }

  /**
   * Clear the dead letter queue
   */
  async clearDeadLetterQueue(): Promise<void> {
    return this.queue.clearDeadLetterQueue()
  }

  /**
   * Bulk remove jobs
   */
  async bulkRemove(jobIds: string[]): Promise<number> {
    return this.queue.bulkRemove(jobIds)
  }

  /**
   * Get cluster info (for horizontal scaling)
   */
  async getClusterInfo(): Promise<Record<string, unknown> | null> {
    return this.queue.getClusterInfo()
  }

  /**
   * Check if this instance is the leader
   */
  isLeader(): boolean {
    return this.queue.isLeader()
  }

  /**
   * Get the underlying bun-queue instance
   */
  getQueue(): BunQueue<T> {
    return this.queue
  }

  /**
   * Subscribe to queue events
   */
  on<E extends keyof QueueEvents>(event: E, handler: QueueEvents[E]): void {
    this.queue.events.on(event, handler)
  }
}

/**
 * Queue events interface
 */
interface QueueEvents {
  jobAdded: (jobId: string, name: string) => void
  jobCompleted: (jobId: string, result: unknown) => void
  jobFailed: (jobId: string, error: Error) => void
  jobProgress: (jobId: string, progress: number) => void
  jobActive: (jobId: string) => void
  jobStalled: (jobId: string) => void
  jobDelayed: (jobId: string, delay: number) => void
  ready: () => void
  error: (error: Error) => void
}

/**
 * Queues opened for dispatching, one per queue name and connection.
 *
 * Every dispatch used to construct its own RedisQueue and never close it. Each
 * one opened a Redis connection, loaded the driver's Lua scripts and started a
 * stalled-job poller, so a web process leaked a connection and a timer per
 * queued job until Redis refused connections. Dispatches now share one queue
 * per name, as a worker does.
 */
const sharedQueues = new Map<string, RedisQueue<unknown>>()

/** The RedisQueue for `name` on this connection, opened once and reused. */
export function sharedRedisQueue<T = unknown>(name: string, config: RedisConnectionConfig): RedisQueue<T> {
  const key = `${name}\u0000${JSON.stringify(config)}`
  let queue = sharedQueues.get(key)

  if (!queue) {
    queue = new RedisQueue<T>(name, config) as unknown as RedisQueue<unknown>
    sharedQueues.set(key, queue)
  }

  return queue as unknown as RedisQueue<T>
}

/** Close every shared queue: at shutdown, or in a test. */
export async function closeSharedRedisQueues(): Promise<void> {
  const queues = [...sharedQueues.values()]
  sharedQueues.clear()
  await Promise.all(queues.map(queue => queue.close()))
}

/**
 * Queue Manager for multiple queue connections
 */
export class StacksQueueManager {
  private queues = new Map<string, RedisQueue<unknown>>()
  private defaultConnection: string = 'default'

  constructor(private config: Record<string, RedisConnectionConfig>) {
    // Initialize queues from config
    for (const [name, connectionConfig] of Object.entries(config)) {
      if (connectionConfig.driver === 'redis') {
        this.queues.set(name, new RedisQueue(name, connectionConfig))
      }
    }
  }

  /**
   * Get a queue by name
   */
  queue<T = unknown>(name?: string): RedisQueue<T> {
    const queueName = name || this.defaultConnection
    let queue = this.queues.get(queueName)

    if (!queue) {
      const config = this.config[queueName]
      if (!config) {
        throw new Error(`Queue "${queueName}" not configured`)
      }

      queue = new RedisQueue(queueName, config)
      this.queues.set(queueName, queue)
    }

    return queue as unknown as RedisQueue<T>
  }

  /**
   * Set the default connection
   */
  setDefaultConnection(name: string): void {
    this.defaultConnection = name
  }

  /**
   * Close all queues
   */
  async closeAll(): Promise<void> {
    const closePromises = Array.from(this.queues.values()).map(q => q.close())
    await Promise.all(closePromises)
    this.queues.clear()
  }
}

/**
 * Create a Redis queue dispatcher
 */
export function createRedisDispatcher<T = unknown>(
  queueName: string,
  config: RedisConnectionConfig,
): (data: T, options?: QueueOption) => Promise<BunJob<T>> {
  return async (data: T, options?: QueueOption) => {
    const queue = sharedRedisQueue<T>(options?.queue || queueName, config)
    return queue.add(data, options)
  }
}

/**
 * Dispatchable job wrapper for Redis queue
 */
export class RedisJob<T = unknown> implements Dispatchable {
  protected options: QueueOption = {}

  constructor(
    private queueName: string,
    private config: RedisConnectionConfig,
    protected data: T,
  ) {}

  async dispatch(): Promise<void> {
    const queue = sharedRedisQueue<T>(this.options.queue || this.queueName, this.config)
    await queue.add(this.data, this.options)
  }

  async dispatchNow(): Promise<void> {
    // For immediate execution, add with immediate flag — worker processes it
    const queue = sharedRedisQueue<T>(this.options.queue || this.queueName, this.config)
    await queue.add(this.data, { ...this.options, immediate: true })
  }

  delay(seconds: number): this {
    this.options.delay = seconds
    return this
  }

  afterResponse(): this {
    this.options.afterResponse = true
    return this
  }

  chain(jobs: Dispatchable[]): this {
    this.options.chainedJobs = jobs
    return this
  }

  onQueue(queue: string): this {
    this.options.queue = queue
    return this
  }

  priority(level: number): this {
    this.options.priority = level
    return this
  }

  tries(count: number): this {
    this.options.maxTries = count
    return this
  }

  timeout(seconds: number): this {
    this.options.timeout = seconds
    return this
  }

  backoff(attempts: number[]): this {
    this.options.backoff = attempts
    return this
  }
}
