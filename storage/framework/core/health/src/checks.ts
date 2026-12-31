import type { HealthCheck, HealthCheckOutcome, HealthCheckRunContext, OpenHealthCheckName } from './types'
import { statfs } from 'node:fs/promises'
import { HealthResult } from './types'

export abstract class BaseHealthCheck implements HealthCheck {
  name: OpenHealthCheckName
  label?: string
  timeoutMs?: number

  constructor(name: OpenHealthCheckName, label?: string, timeoutMs?: number) {
    this.name = name
    this.label = label
    this.timeoutMs = timeoutMs
  }

  /** Set a human-friendly display label for this check. */
  withLabel(label: string): this {
    this.label = label
    return this
  }

  /** Override the timeout (ms) for this check. */
  withTimeout(timeoutMs: number): this {
    this.timeoutMs = timeoutMs
    return this
  }

  abstract run(context?: HealthCheckRunContext): Promise<HealthCheckOutcome> | HealthCheckOutcome
}

// =============================================================================
// 1. DatabaseCheck
// =============================================================================

export interface DatabaseCheckOptions {
  name?: OpenHealthCheckName
  label?: string
  timeoutMs?: number
  query?: string
  /** Optional injectable database probe function (defaults to `SELECT 1` via `@stacksjs/database/runtime`). */
  check?: () => Promise<unknown> | unknown
}

export class DatabaseCheck extends BaseHealthCheck {
  private readonly query: string
  private readonly customCheck?: () => Promise<unknown> | unknown

  constructor(options: DatabaseCheckOptions = {}) {
    super(options.name ?? 'database', options.label ?? 'Database', options.timeoutMs)
    this.query = options.query ?? 'SELECT 1'
    this.customCheck = options.check
  }

  static new(options?: DatabaseCheckOptions): DatabaseCheck {
    return new DatabaseCheck(options)
  }

  async run(): Promise<HealthCheckOutcome> {
    try {
      if (this.customCheck) {
        if (await this.customCheck() === false)
          return HealthResult.failed('Database probe failed', { query: this.query })
      }
      else {
        const { db } = await import('@stacksjs/database/runtime')
        await db.unsafe(this.query).execute()
      }

      return HealthResult.ok('Connected', { query: this.query })
    }
    catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return HealthResult.failed(`Database unreachable: ${message}`, { error: message, query: this.query })
    }
  }
}

// =============================================================================
// 2. CacheCheck
// =============================================================================

export interface CacheProbeStore {
  set: (key: string, value: string, ttlSeconds?: number) => Promise<unknown> | unknown
  get: (key: string) => Promise<unknown> | unknown
  delete?: (key: string) => Promise<unknown> | unknown
  del?: (key: string) => Promise<unknown> | unknown
}

export interface CacheCheckOptions {
  name?: OpenHealthCheckName
  label?: string
  timeoutMs?: number
  keyPrefix?: string
  /** Injectable cache probe store (defaults to `@stacksjs/cache`). */
  store?: CacheProbeStore
  /** Custom probe callback overriding default write/read/delete probe. */
  check?: () => Promise<boolean> | boolean
}

export class CacheCheck extends BaseHealthCheck {
  private readonly keyPrefix: string
  private readonly store?: CacheProbeStore
  private readonly customCheck?: () => Promise<boolean> | boolean

  constructor(options: CacheCheckOptions = {}) {
    super(options.name ?? 'cache', options.label ?? 'Cache', options.timeoutMs)
    this.keyPrefix = options.keyPrefix ?? 'stacks:health:probe:'
    this.store = options.store
    this.customCheck = options.check
  }

  static new(options?: CacheCheckOptions): CacheCheck {
    return new CacheCheck(options)
  }

  async run(): Promise<HealthCheckOutcome> {
    try {
      if (this.customCheck) {
        const ok = await this.customCheck()
        return ok ? HealthResult.ok('Cache operational') : HealthResult.failed('Cache probe failed')
      }

      const probeKey = `${this.keyPrefix}${crypto.randomUUID()}`
      const expected = `ok-${Date.now()}`

      const store: CacheProbeStore = this.store ?? (await import('@stacksjs/cache') as unknown as { cache: CacheProbeStore }).cache
      let actual: unknown
      await store.set(probeKey, expected, 30)

      try {
        actual = await store.get(probeKey)
      }
      finally {
        try {
          if (typeof store.delete === 'function')
            await store.delete(probeKey)
          else if (typeof store.del === 'function')
            await store.del(probeKey)
        }
        catch {
          // Best-effort cleanup of probe key
        }
      }

      if (actual !== expected) {
        return HealthResult.failed('Cache read/write probe mismatch', { expected, actual })
      }

      return HealthResult.ok('Cache operational')
    }
    catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return HealthResult.failed(`Cache check failed: ${message}`, { error: message })
    }
  }
}

// =============================================================================
// 3. QueueCheck
// =============================================================================

export interface QueueHealthStats {
  failed?: number
  pending?: number
  queue?: string
}

export interface QueueCheckOptions {
  name?: OpenHealthCheckName
  label?: string
  timeoutMs?: number
  warnFailedJobs?: number
  failFailedJobs?: number
  warnPendingJobs?: number
  failPendingJobs?: number
  /** Injectable stats provider; defaults to querying `failed_jobs` and `jobs` tables. */
  getStats?: () => Promise<QueueHealthStats> | QueueHealthStats
}

/** A "table does not exist" error, as SQLite, MySQL and Postgres word it. */
export function isMissingTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /no such table|doesn't exist|does not exist|undefined[_ ]table|42P01|ER_NO_SUCH_TABLE/i.test(message)
}

/**
 * Count a queue table's rows, reading a missing table as 0.
 *
 * Only a missing table: every error used to read as 0, so with the database
 * unreachable the queue check said "Queue healthy (0 pending, 0 failed)".
 * Anything else now reaches run(), which reports it as a failure.
 */
export async function countJobRows(
  db: { unsafe: (sql: string) => { execute: () => Promise<unknown> } },
  table: 'jobs' | 'failed_jobs',
): Promise<number> {
  try {
    const rows = await db.unsafe(`SELECT COUNT(*) AS count FROM ${table}`).execute() as Array<{ count: number | string }>
    return Number(rows[0]?.count ?? 0)
  }
  catch (error) {
    if (isMissingTableError(error))
      return 0

    throw error
  }
}

export class QueueCheck extends BaseHealthCheck {
  private readonly warnFailedJobs: number
  private readonly failFailedJobs: number
  private readonly warnPendingJobs?: number
  private readonly failPendingJobs?: number
  private readonly getStats?: () => Promise<QueueHealthStats> | QueueHealthStats

  constructor(options: QueueCheckOptions = {}) {
    super(options.name ?? 'queue', options.label ?? 'Queue', options.timeoutMs)
    this.warnFailedJobs = options.warnFailedJobs ?? 1
    this.failFailedJobs = options.failFailedJobs ?? 10
    this.warnPendingJobs = options.warnPendingJobs
    this.failPendingJobs = options.failPendingJobs
    this.getStats = options.getStats
  }

  static new(options?: QueueCheckOptions): QueueCheck {
    return new QueueCheck(options)
  }

  private async defaultStats(): Promise<QueueHealthStats> {
    const { db } = await import('@stacksjs/database/runtime')
    return {
      failed: await countJobRows(db, 'failed_jobs'),
      pending: await countJobRows(db, 'jobs'),
    }
  }

  async run(): Promise<HealthCheckOutcome> {
    try {
      const stats = this.getStats ? await this.getStats() : await this.defaultStats()
      const failed = stats.failed ?? 0
      const pending = stats.pending ?? 0
      if (!Number.isFinite(failed) || !Number.isFinite(pending) || failed < 0 || pending < 0)
        return HealthResult.failed('Queue stats reported invalid job counts', { failed, pending })

      const meta = { failed, pending, ...(stats.queue ? { queue: stats.queue } : {}) }

      if (failed >= this.failFailedJobs) {
        return HealthResult.failed(`${failed} failed jobs (threshold: ${this.failFailedJobs})`, meta)
      }

      if (this.failPendingJobs !== undefined && pending >= this.failPendingJobs) {
        return HealthResult.failed(`${pending} pending jobs (threshold: ${this.failPendingJobs})`, meta)
      }

      if (failed >= this.warnFailedJobs) {
        return HealthResult.warning(`${failed} failed jobs`, meta)
      }

      if (this.warnPendingJobs !== undefined && pending >= this.warnPendingJobs) {
        return HealthResult.warning(`${pending} pending jobs`, meta)
      }

      return HealthResult.ok(`Queue healthy (${pending} pending, ${failed} failed)`, meta)
    }
    catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return HealthResult.failed(`Queue check failed: ${message}`, { error: message })
    }
  }
}

// =============================================================================
// 4. ScheduleCheck
// =============================================================================

let lastScheduleHeartbeatMs: number | null = null

/** Record a scheduler heartbeat timestamp (defaults to `Date.now()`). */
export function recordScheduleHeartbeat(atMs: number = Date.now()): void {
  lastScheduleHeartbeatMs = atMs
}

/** Return the last recorded scheduler heartbeat timestamp (epoch ms), or `null`. */
export function getScheduleHeartbeat(): number | null {
  return lastScheduleHeartbeatMs
}

/** Reset the in-memory scheduler heartbeat (useful in tests). */
export function resetScheduleHeartbeat(): void {
  lastScheduleHeartbeatMs = null
}

export interface ScheduleCheckOptions {
  name?: OpenHealthCheckName
  label?: string
  timeoutMs?: number
  /** Maximum allowed heartbeat age in seconds before failing (default: 120). */
  maxAgeSeconds?: number
  /** Optional heartbeat age in seconds before warning. */
  warnAgeSeconds?: number
  /** Injectable heartbeat timestamp provider (epoch ms or Date or null). */
  getLastHeartbeat?: () => Promise<number | Date | null> | number | Date | null
  /** Injectable clock function (defaults to `Date.now`). */
  now?: () => number
}

export class ScheduleCheck extends BaseHealthCheck {
  private readonly maxAgeSeconds: number
  private readonly warnAgeSeconds?: number
  private readonly getLastHeartbeat: () => Promise<number | Date | null> | number | Date | null
  private readonly now: () => number

  constructor(options: ScheduleCheckOptions = {}) {
    super(options.name ?? 'schedule', options.label ?? 'Schedule', options.timeoutMs)
    this.maxAgeSeconds = options.maxAgeSeconds ?? 120
    this.warnAgeSeconds = options.warnAgeSeconds
    this.getLastHeartbeat = options.getLastHeartbeat ?? getScheduleHeartbeat
    this.now = options.now ?? Date.now
  }

  static new(options?: ScheduleCheckOptions): ScheduleCheck {
    return new ScheduleCheck(options)
  }

  async run(): Promise<HealthCheckOutcome> {
    const raw = await this.getLastHeartbeat()
    if (raw === null || raw === undefined) {
      return HealthResult.failed('Scheduler has not reported a heartbeat yet')
    }

    const heartbeatMs = raw instanceof Date ? raw.getTime() : raw
    if (typeof heartbeatMs !== 'number' || !Number.isFinite(heartbeatMs))
      return HealthResult.failed('Scheduler reported an invalid heartbeat timestamp')

    const ageSeconds = Math.max(0, Math.round((this.now() - heartbeatMs) / 1000))
    const meta = { lastHeartbeatAt: new Date(heartbeatMs).toISOString(), ageSeconds, maxAgeSeconds: this.maxAgeSeconds }

    if (ageSeconds > this.maxAgeSeconds) {
      return HealthResult.failed(`Last heartbeat was ${ageSeconds}s ago (max ${this.maxAgeSeconds}s)`, meta)
    }

    if (this.warnAgeSeconds !== undefined && ageSeconds > this.warnAgeSeconds) {
      return HealthResult.warning(`Last heartbeat was ${ageSeconds}s ago`, meta)
    }

    return HealthResult.ok(`Last ran ${ageSeconds}s ago`, meta)
  }
}

// =============================================================================
// 5. DiskSpaceCheck
// =============================================================================

export interface DiskSpaceUsage {
  usedPercent: number
  freeBytes?: number
  totalBytes?: number
}

export interface DiskSpaceCheckOptions {
  name?: OpenHealthCheckName
  label?: string
  timeoutMs?: number
  path?: string
  warnWhenUsedPercent?: number
  failWhenUsedPercent?: number
  /** Injectable disk usage probe (defaults to `fs.statfs`). */
  getDiskUsage?: (path: string) => Promise<DiskSpaceUsage> | DiskSpaceUsage
}

async function defaultDiskUsage(targetPath: string): Promise<DiskSpaceUsage> {
  const stats = await statfs(targetPath)
  const blockSize = Number(stats.bsize)
  const totalBytes = Number(stats.blocks) * blockSize
  const freeBytes = Number(stats.bavail) * blockSize
  const usedBytes = Math.max(0, totalBytes - freeBytes)
  const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 10000) / 100 : 0
  return { usedPercent, freeBytes, totalBytes }
}

export class DiskSpaceCheck extends BaseHealthCheck {
  private readonly path: string
  private readonly warnWhenUsedPercent: number
  private readonly failWhenUsedPercent: number
  private readonly getDiskUsage: (path: string) => Promise<DiskSpaceUsage> | DiskSpaceUsage

  constructor(options: DiskSpaceCheckOptions = {}) {
    super(options.name ?? 'disk_space', options.label ?? 'Disk Space', options.timeoutMs)
    this.path = options.path ?? '/'
    this.warnWhenUsedPercent = options.warnWhenUsedPercent ?? 70
    this.failWhenUsedPercent = options.failWhenUsedPercent ?? 90
    this.getDiskUsage = options.getDiskUsage ?? defaultDiskUsage
  }

  static new(options?: DiskSpaceCheckOptions): DiskSpaceCheck {
    return new DiskSpaceCheck(options)
  }

  async run(): Promise<HealthCheckOutcome> {
    const usage = await this.getDiskUsage(this.path)
    if (!Number.isFinite(usage.usedPercent) || usage.usedPercent < 0)
      return HealthResult.failed('Disk usage probe returned an invalid percentage', { path: this.path })

    const pct = Math.round(usage.usedPercent * 10) / 10
    const meta = {
      path: this.path,
      usedPercent: pct,
      ...(usage.freeBytes !== undefined ? { freeBytes: usage.freeBytes } : {}),
      ...(usage.totalBytes !== undefined ? { totalBytes: usage.totalBytes } : {}),
    }

    if (pct >= this.failWhenUsedPercent) {
      return HealthResult.failed(`Disk is ${pct}% full (threshold: ${this.failWhenUsedPercent}%)`, meta)
    }

    if (pct >= this.warnWhenUsedPercent) {
      return HealthResult.warning(`Disk is ${pct}% full (warning: ${this.warnWhenUsedPercent}%)`, meta)
    }

    return HealthResult.ok(`${pct}% used`, meta)
  }
}

// =============================================================================
// 6. MemoryCheck
// =============================================================================

export interface MemoryCheckOptions {
  name?: OpenHealthCheckName
  label?: string
  timeoutMs?: number
  metric?: 'rss' | 'heapUsed'
  warnMb?: number
  failMb?: number
  /** Injectable memory usage provider (defaults to `process.memoryUsage`). */
  getMemoryUsage?: () => { rss: number, heapUsed: number, heapTotal?: number }
}

export class MemoryCheck extends BaseHealthCheck {
  private readonly metric: 'rss' | 'heapUsed'
  private readonly warnMb: number
  private readonly failMb: number
  private readonly getMemoryUsage: () => { rss: number, heapUsed: number, heapTotal?: number }

  constructor(options: MemoryCheckOptions = {}) {
    super(options.name ?? 'memory', options.label ?? 'Memory', options.timeoutMs)
    this.metric = options.metric ?? 'rss'
    this.warnMb = options.warnMb ?? 512
    this.failMb = options.failMb ?? 1024
    this.getMemoryUsage = options.getMemoryUsage ?? (() => process.memoryUsage())
  }

  static new(options?: MemoryCheckOptions): MemoryCheck {
    return new MemoryCheck(options)
  }

  run(): HealthCheckOutcome {
    const usage = this.getMemoryUsage()
    const bytes = this.metric === 'heapUsed' ? usage.heapUsed : usage.rss
    if (!Number.isFinite(bytes) || bytes < 0)
      return HealthResult.failed('Memory usage probe returned invalid bytes', { metric: this.metric })

    const usedMb = Math.round((bytes / (1024 * 1024)) * 10) / 10
    const meta = {
      metric: this.metric,
      usedMb,
      rssMb: Math.round((usage.rss / (1024 * 1024)) * 10) / 10,
      heapUsedMb: Math.round((usage.heapUsed / (1024 * 1024)) * 10) / 10,
      warnMb: this.warnMb,
      failMb: this.failMb,
    }

    if (usedMb >= this.failMb) {
      return HealthResult.failed(`Memory usage ${usedMb} MB exceeds ${this.failMb} MB`, meta)
    }

    if (usedMb >= this.warnMb) {
      return HealthResult.warning(`Memory usage ${usedMb} MB exceeds ${this.warnMb} MB`, meta)
    }

    return HealthResult.ok(`${usedMb} MB (${this.metric})`, meta)
  }
}

// =============================================================================
// 7. EnvironmentCheck
// =============================================================================

export type KnownAppEnvironment =
  | 'production'
  | 'staging'
  | 'development'
  | 'local'
  | 'testing'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

export interface EnvironmentCheckOptions {
  name?: OpenHealthCheckName
  label?: string
  expected?: KnownAppEnvironment
  /** Injectable environment reader (defaults to `process.env.APP_ENV`). */
  getEnv?: () => string | undefined
}

export class EnvironmentCheck extends BaseHealthCheck {
  private readonly expected: string
  private readonly getEnv: () => string | undefined

  constructor(options: EnvironmentCheckOptions = {}) {
    super(options.name ?? 'environment', options.label ?? 'Environment')
    this.expected = options.expected ?? 'production'
    this.getEnv = options.getEnv ?? (() => process.env.APP_ENV || process.env.NODE_ENV)
  }

  static new(options?: EnvironmentCheckOptions): EnvironmentCheck {
    return new EnvironmentCheck(options)
  }

  run(): HealthCheckOutcome {
    const actual = this.getEnv() ?? 'unknown'
    const meta = { expected: this.expected, actual }

    if (actual !== this.expected) {
      return HealthResult.failed(`Expected environment "${this.expected}", got "${actual}"`, meta)
    }

    return HealthResult.ok(actual, meta)
  }
}

// =============================================================================
// 8. DebugModeCheck
// =============================================================================

export interface DebugModeCheckOptions {
  name?: OpenHealthCheckName
  label?: string
  /** Severity when `APP_DEBUG=true` in production (default: `'failed'`). */
  severity?: 'warning' | 'failed'
  /** Require debug mode to be off in all environments, not only production (default: `false`). */
  alwaysEnforce?: boolean
  /** Injectable debug reader (defaults to `process.env.APP_DEBUG`). */
  isDebug?: () => boolean
  /** Injectable env reader (defaults to `process.env.APP_ENV || process.env.NODE_ENV`). */
  getEnv?: () => string | undefined
}

export class DebugModeCheck extends BaseHealthCheck {
  private readonly severity: 'warning' | 'failed'
  private readonly alwaysEnforce: boolean
  private readonly isDebug: () => boolean
  private readonly getEnv: () => string | undefined

  constructor(options: DebugModeCheckOptions = {}) {
    super(options.name ?? 'debug_mode', options.label ?? 'Debug Mode')
    this.severity = options.severity ?? 'failed'
    this.alwaysEnforce = options.alwaysEnforce ?? false
    this.isDebug = options.isDebug ?? (() => {
      const raw = (process.env.APP_DEBUG ?? process.env.DEBUG ?? '').trim().toLowerCase()
      return raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on'
    })
    this.getEnv = options.getEnv ?? (() => process.env.APP_ENV || process.env.NODE_ENV)
  }

  static new(options?: DebugModeCheckOptions): DebugModeCheck {
    return new DebugModeCheck(options)
  }

  run(): HealthCheckOutcome {
    const debug = this.isDebug()
    const env = this.getEnv() ?? 'unknown'
    const meta = { debug, env }

    const isProd = env.toLowerCase() === 'production' || env.toLowerCase() === 'prod'

    if (debug && (this.alwaysEnforce || isProd)) {
      const summary = isProd
        ? 'Debug mode (DEBUG / APP_DEBUG) is enabled in production'
        : 'Debug mode is enabled'
      return this.severity === 'warning'
        ? HealthResult.warning(summary, meta)
        : HealthResult.failed(summary, meta)
    }

    return HealthResult.ok(debug ? `Debug enabled (${env})` : 'Debug disabled', meta)
  }
}

// =============================================================================
// 9. PingCheck
// =============================================================================

export interface PingCheckOptions {
  url: string
  name?: OpenHealthCheckName
  label?: string
  timeoutMs?: number
  expectedStatus?: number | readonly number[]
  headers?: Readonly<Record<string, string>>
  /** Injectable fetch implementation (defaults to global `fetch`). */
  fetcher?: typeof fetch
}

export class PingCheck extends BaseHealthCheck {
  private static readonly DEFAULT_TIMEOUT_MS = 3000
  private readonly url: string
  private readonly expectedStatuses: number[]
  private readonly headers?: Readonly<Record<string, string>>
  private readonly fetcher: typeof fetch

  constructor(options: PingCheckOptions) {
    // Leave `timeoutMs` undefined when not explicitly configured so
    // `Health.run({ timeoutMs })` can override the default 3000ms timeout.
    super(options.name ?? 'ping', options.label ?? `Ping ${options.url}`, options.timeoutMs)
    this.url = options.url
    this.expectedStatuses = Array.isArray(options.expectedStatus)
      ? [...options.expectedStatus]
      : [options.expectedStatus ?? 200]
    this.headers = options.headers
    this.fetcher = options.fetcher ?? fetch
  }

  static new(options: PingCheckOptions): PingCheck {
    return new PingCheck(options)
  }

  async run(context?: HealthCheckRunContext): Promise<HealthCheckOutcome> {
    const controller = new AbortController()
    const effectiveTimeoutMs = this.timeoutMs ?? context?.timeoutMs ?? PingCheck.DEFAULT_TIMEOUT_MS
    const timer = effectiveTimeoutMs > 0
      ? setTimeout(() => controller.abort(), effectiveTimeoutMs)
      : undefined
    const signal = context?.signal
      ? AbortSignal.any([controller.signal, context.signal])
      : controller.signal

    try {
      const response = await this.fetcher(this.url, {
        method: 'GET',
        headers: this.headers,
        signal,
      })

      // Release response body immediately to avoid leaking sockets/connections
      await response.body?.cancel().catch(() => {})

      const meta = { url: this.url, statusCode: response.status }

      if (!this.expectedStatuses.includes(response.status)) {
        return HealthResult.failed(`Unexpected HTTP ${response.status} from ${this.url}`, meta)
      }

      return HealthResult.ok(`HTTP ${response.status}`, meta)
    }
    catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return HealthResult.failed(`Ping to ${this.url} failed: ${message}`, { url: this.url, error: message })
    }
    finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}

// =============================================================================
// 10. CustomCheck
// =============================================================================

export type CustomCheckCallback = () => Promise<HealthCheckOutcome | boolean> | HealthCheckOutcome | boolean

export interface CustomCheckOptions {
  label?: string
  timeoutMs?: number
}

export class CustomCheck extends BaseHealthCheck {
  private readonly callback: CustomCheckCallback

  constructor(name: OpenHealthCheckName, callback: CustomCheckCallback, options: CustomCheckOptions = {}) {
    super(name, options.label ?? name, options.timeoutMs)
    this.callback = callback
  }

  static new(name: OpenHealthCheckName, callback: CustomCheckCallback, options?: CustomCheckOptions): CustomCheck {
    return new CustomCheck(name, callback, options)
  }

  async run(): Promise<HealthCheckOutcome> {
    const result = await this.callback()
    if (typeof result === 'boolean') {
      return result ? HealthResult.ok('OK') : HealthResult.failed('Check returned false')
    }

    return result
  }
}
