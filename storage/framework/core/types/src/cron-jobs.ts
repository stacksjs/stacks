import type { DeepPartial } from './utils'

export type Job = JobOptions
export type Jobs = Job[]
export type CronJob = Job
export type CronJobs = Jobs

export enum Every {
  Second = '* * * * * *',
  FiveSeconds = '*/5 * * * * *',
  TenSeconds = '*/10 * * * * *',
  ThirtySeconds = '*/30 * * * * *',
  Minute = '* * * * *',
  TwoMinutes = '*/2 * * * *',
  FiveMinutes = '*/5 * * * *',
  TenMinutes = '*/10 * * * *',
  FifteenMinutes = '*/15 * * * *',
  ThirtyMinutes = '*/30 * * * *',
  Hour = '0 * * * *',
  HalfHour = '0,30 * * * *',
  Day = '0 0 * * *',
  Week = '0 0 * * 0',
  Weekday = '0 0 * * 1-5',
  Weekend = '0 0 * * 0,6',
  Month = '0 0 1 * *',
  Year = '0 0 1 1 *',
}

/**
 * A job's handler, carrying the shape of the payload it expects.
 *
 * The parameter used to be `_data?: any`, which meant a job could declare
 * `handle(payload: { email: string, name: string })` and have nothing enforce
 * it: `dispatch` took its own unrelated generic, so `dispatch({ emial: … })`,
 * `dispatch('a bare string')` and even `dispatch()` all compiled against a
 * job that requires an address. The declared payload was decorative.
 */
export type JobHandler<T = unknown> = (_data: T, _context?: unknown) => Promise<unknown> | unknown

/**
 * Represents different backoff strategies for job retries
 */
type BackoffStrategy = 'fixed' | 'exponential' | 'linear' | 'random'

export interface JitterConfig {
  /**
   * `false` keeps the delays exact. A `jitter` block without it is on.
   */
  enabled: boolean
  /**
   * How far a delay may move up or down, as a fraction of it (0-1). 0.2 by default.
   */
  factor?: number
  /**
   * The least a delay may become through jitter, in milliseconds
   */
  minDelay?: number
  /**
   * The most a delay may become through jitter, in milliseconds
   */
  maxDelay?: number
}

export interface BackoffConfig {
  /**
   * The strategy to use for calculating delay between retries.
   * `exponential` when it is left out.
   */
  strategy: BackoffStrategy
  /**
   * The delay before the first retry, in milliseconds. 1000 by default.
   */
  initialDelay: number
  /**
   * What the delay grows by. `exponential` multiplies it by this for every
   * retry (2 by default); `linear` adds this many times `initialDelay` (1 by
   * default); `random` picks up to this many times `initialDelay` when there
   * is no `maxDelay` (2 by default). `fixed` does not use it.
   */
  factor?: number
  /**
   * Maximum delay between retries in milliseconds, jitter included.
   * 12 hours by default.
   */
  maxDelay?: number
  /**
   * Jitter configuration to add randomness to delays
   */
  jitter?: JitterConfig
}

export interface JobOptions<T = unknown> {
  /**
   * The name of the job
   */
  name?: string
  /**
   * Job handler function or identifier string
   */
  handle?: string | JobHandler<T>
  /**
   * Action identifier
   */
  action?: string
  /**
   * Job description
   */
  description?: string
  /**
   * Queue name
   */
  queue?: string
  /**
   * Timezone for scheduling
   */
  timezone?: string
  /**
   * Number of retry attempts. The worker uses positive integer counts.
   * An omitted count follows the queue's default.
   */
  tries?: number
  /**
   * Simple backoff configuration using delay values, in seconds.
   * Can be a single number for fixed delay,
   * or an array of delays for custom retry delays
   */
  backoff?: number | number[]
  /**
   * Advanced backoff configuration, in milliseconds. Used instead of `backoff`
   * when a job sets both.
   *
   * `DeepPartial`, because `config/queue.ts` declares every member of it -
   * including the nested `jitter` block - as optional
   * and the worker fills what is missing - so a config setting only `factor`
   * is legal, and was previously reaching this field through a cast.
   */
  backoffConfig?: DeepPartial<BackoffConfig>
  /**
   * Rate limiting configuration
   * Can be a string like "5/minute" or an Every object
   */
  rate?: string | Every
  /**
   * Whether the job is enabled
   */
  enabled?: boolean
  /**
   * Maximum execution time in milliseconds
   */
  timeout?: number
  /**
   * The job's own reservation lease. While it runs, the worker renews its
   * reservation every third of `ttlSeconds`; a job whose worker died returns
   * to the queue within `ttlSeconds` of the last renewal. Defaults to
   * `STACKS_QUEUE_RESERVATION_TTL_SEC` (1 hour) on the database driver and to
   * the queue's `stalledThreshold` on Redis.
   */
  lease?: { ttlSeconds: number }
  /**
   * Unique job key to prevent duplicates
   */
  key?: string
  /**
   * Time-to-live in seconds for the job key
   */
  ttl?: number
  /**
   * Whether to run the job immediately when added
   */
  immediate?: boolean
  /**
   * Custom metadata for the job
   */
  meta?: Record<string, unknown>
}
