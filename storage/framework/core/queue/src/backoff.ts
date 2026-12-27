/**
 * How long a failed job waits before its next try, for every driver.
 *
 * A job says so with `backoff` (seconds, one number or one per try) or with
 * `backoffConfig` (a strategy, in milliseconds). `backoffConfig` used to be
 * typed, stored and scaffolded while no worker read it.
 */

import type { JobOptions } from '@stacksjs/types'
import process from 'node:process'

export type JobBackoffConfig = NonNullable<JobOptions['backoffConfig']>

export interface BackoffSettings {
  /** Seconds between tries, or one entry per try. */
  backoff?: number | number[]
  /** Used instead of `backoff` when both are given. */
  backoffConfig?: JobBackoffConfig
}

/** The longest wait of a `backoffConfig` without a `maxDelay`: 12 hours, the most SQS can hold a message back. */
const DEFAULT_MAX_DELAY_MS = 43_200_000

/** The most delays a Redis job is stored with. Later tries repeat the last one. */
const MAX_STORED_DELAYS = 100

/**
 * The settings of the first source that has any: what the dispatch asked for,
 * then what the job file declares. The two settings of one source stay
 * together, so a dispatch's plain `backoff` is not overruled by a
 * `backoffConfig` in the job file.
 */
export function backoffSettings(...sources: Array<{ backoff?: unknown, backoffConfig?: unknown } | undefined>): BackoffSettings {
  for (const source of sources) {
    const backoff = typeof source?.backoff === 'number' || Array.isArray(source?.backoff) ? source.backoff as number | number[] : undefined
    const config = source?.backoffConfig
    const backoffConfig = config && typeof config === 'object' && Object.values(config).some(value => value !== undefined)
      ? config as JobBackoffConfig
      : undefined
    if (backoff !== undefined || backoffConfig)
      return { ...(backoff === undefined ? {} : { backoff }), ...(backoffConfig ? { backoffConfig } : {}) }
  }

  return {}
}

/** A usable number of at least zero, or undefined. */
function amount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** A random number from 0 to 1, whatever `random` answers. */
function sampleOf(random: () => number): number {
  const value = random()
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

/**
 * The wait in milliseconds after the `attempt`th try failed, by `config`.
 *
 * With `d` the `initialDelay` (1000) and `f` the `factor`:
 *
 * - `fixed`: always `d`
 * - `linear`: `d`, `d + f*d`, `d + 2*f*d`, ... (`f` is 1 by default)
 * - `exponential`: `d`, `d*f`, `d*f*f`, ... (`f` is 2 by default)
 * - `random`: anywhere from `d` to `maxDelay`, or to `d*f` without one
 *
 * An omitted strategy is `exponential`. `jitter` moves the delay up or down by
 * at most its `factor` (0.2), within its own `minDelay` and `maxDelay`. Without
 * a `jitter` block a retry is spread like one with a plain `backoff`. Nothing
 * passes `maxDelay`.
 */
export function backoffConfigDelayMs(config: JobBackoffConfig, attempt: number, random: () => number = Math.random): number {
  const initial = amount(config.initialDelay) ?? 1000
  const ceiling = amount(config.maxDelay) ?? Math.max(initial, DEFAULT_MAX_DELAY_MS)
  const retries = Math.max(0, Math.floor(Number(attempt) || 1) - 1)

  let delay: number
  if (initial === 0 && config.strategy !== 'random')
    delay = 0
  else if (config.strategy === 'fixed')
    delay = initial
  else if (config.strategy === 'linear')
    delay = initial * (1 + (amount(config.factor) ?? 1) * retries)
  else if (config.strategy === 'random')
    delay = initial + Math.max(0, (amount(config.maxDelay) ?? initial * (amount(config.factor) ?? 2)) - initial) * sampleOf(random)
  else
    delay = initial * (amount(config.factor) ?? 2) ** retries
  // Before the jitter, so that jobs which have reached the maximum still spread.
  delay = Math.min(delay, ceiling)

  const jitter = config.jitter

  if (jitter && jitter.enabled !== false) {
    delay += delay * Math.min(1, amount(jitter.factor) ?? 0.2) * (2 * sampleOf(random) - 1)
    delay = Math.min(Math.max(delay, amount(jitter.minDelay) ?? 0), amount(jitter.maxDelay) ?? Number.POSITIVE_INFINITY)
  }
  else if (!jitter && config.strategy !== 'random') {
    delay += delay * getRetryJitterRatio() * sampleOf(random)
  }

  return Math.round(Math.min(delay, ceiling))
}

/**
 * The waits of a job with `tries` tries, one per retry, for a driver that
 * keeps the schedule with the job. Jitter is drawn here, for each job anew.
 */
export function backoffConfigSchedule(config: JobBackoffConfig, tries: number): number[] {
  const length = Math.min(Math.max(1, Math.floor(Number(tries) || 1) - 1), MAX_STORED_DELAYS)
  return Array.from({ length }, (_, index) => backoffConfigDelayMs(config, index + 1))
}

/**
 * How far retries are spread past their backoff delay, as a fraction of it.
 * Override with `STACKS_QUEUE_RETRY_JITTER`; `0` disables spreading entirely.
 * Clamped to 0..1.
 */
function getRetryJitterRatio(): number {
  const raw = process.env.STACKS_QUEUE_RETRY_JITTER
  if (raw === undefined)
    return 0.2

  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0)
    return 0.2

  return Math.min(n, 1)
}

/**
 * Spread a retry across a window so a downstream outage does not resynchronise
 * every failed job onto the same second.
 *
 * Without this, a provider going down for a minute failed N jobs at once, and
 * `backoff[0]` sent all N back at once, and they failed together again: the
 * herd never breaks up, and each wave hits the recovering dependency harder
 * than the last (stacksjs/stacks#2282 item 2).
 *
 * The spread is **additive only**. Classic full jitter picks uniformly from
 * `[0, delay]`, which retries sooner than asked, and `backoff` here is
 * frequently a rate-limit accommodation ("wait 60s, the API says so") rather
 * than a politeness hint. Retrying at 12s because a coin came up short would
 * be a behaviour change with a real failure mode, so the window opens after
 * the configured delay, never before it.
 *
 * A delay of zero stays zero: someone who asked for an immediate retry gets
 * one.
 *
 * Exported for testing with a supplied `random`, since asserting on a spread
 * needs a deterministic source.
 */
export function applyRetryJitter(
  delaySeconds: number,
  ratio: number,
  random: () => number = Math.random,
): number {
  if (!(delaySeconds > 0) || !Number.isFinite(delaySeconds) || !Number.isFinite(ratio) || ratio <= 0)
    return delaySeconds

  const jittered = Math.round(delaySeconds + delaySeconds * ratio * sampleOf(random))
  return Number.isFinite(jittered) ? jittered : delaySeconds
}

/**
 * Seconds to wait before a failed job's next attempt: the `backoff` entry for
 * this attempt (or the single number), 30 by default, raised to a provider's
 * Retry-After when the error carries a longer one, then jittered. With a
 * `backoffConfig` the wait comes from that instead, rounded up to a second
 * because a `jobs` row and an SQS message can wait no less.
 *
 * A bad entry (NaN, negative, not a number) falls back to 30 rather than
 * making the job due at once, which would be a hot retry loop
 * (stacksjs/stacks#1957 queue sweep).
 */
export function retryDelaySeconds(settings: BackoffSettings, attempt: number, error: unknown): number {
  const { backoff, backoffConfig } = settings
  // Honor explicit provider rate-limit Retry-After guidance when present.
  const retryAfterSec = readRetryAfterSec(error)

  if (backoffConfig) {
    const configured = Math.ceil(backoffConfigDelayMs(backoffConfig, attempt) / 1000)
    return retryAfterSec !== undefined && retryAfterSec > configured
      ? applyRetryJitter(retryAfterSec, getRetryJitterRatio())
      : configured
  }

  let chosen: unknown = 30
  if (Array.isArray(backoff) && backoff.length > 0)
    chosen = backoff[Math.min(Math.max(attempt, 1) - 1, backoff.length - 1)]
  else if (typeof backoff === 'number' && backoff >= 0)
    chosen = backoff

  let delay = Number(chosen)
  if (!Number.isFinite(delay) || delay < 0)
    delay = 30

  if (retryAfterSec !== undefined && retryAfterSec > delay)
    delay = retryAfterSec

  // Spread the retry so a downstream outage doesn't send every job it
  // failed back at the same instant. See applyRetryJitter.
  return applyRetryJitter(delay, getRetryJitterRatio())
}

function readRetryAfterSec(e: unknown): number | undefined {
  if (!e || typeof e !== 'object') return undefined

  const record = e as { retryAfterSeconds?: unknown, retryAfter?: unknown }
  const candidate = record.retryAfterSeconds ?? record.retryAfter
  const parsed = typeof candidate === 'number' ? candidate : typeof candidate === 'string' ? Number(candidate) : Number.NaN
  return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : undefined
}
