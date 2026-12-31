import type {
  HealthCheck,
  HealthCheckOutcome,
  HealthCheckResult,
  HealthRegistryOptions,
  HealthReport,
  HealthRunOptions,
  HealthStatus,
  HealthStatusChangeEvent,
  HealthStatusChangeListener,
} from './types'

const DEFAULT_CHECK_TIMEOUT_MS = 5000

function computeOverallStatus(results: readonly HealthCheckResult[]): HealthStatus {
  let hasWarning = false

  for (const result of results) {
    if (result.status === 'failed') return 'failed'

    if (result.status === 'warning') hasWarning = true
  }

  return hasWarning ? 'warning' : 'ok'
}

async function runCheckWithTimeout(
  check: HealthCheck,
  timeoutMs: number,
): Promise<HealthCheckResult> {
  const startedAt = performance.now()
  const label = check.label || check.name
  let timer: ReturnType<typeof setTimeout> | undefined
  const abortController = new AbortController()

  try {
    const execution = Promise.resolve().then(() => check.run({ timeoutMs, signal: abortController.signal }))
    // Attach a noop rejection handler so a late rejection after timeout never triggers unhandledRejection
    execution.catch(() => {})

    const outcome: HealthCheckOutcome = timeoutMs > 0
      ? await Promise.race([
          execution,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              abortController.abort()
              reject(new Error(`Health check "${check.name}" timed out after ${timeoutMs}ms`))
            }, timeoutMs)
          }),
        ])
      : await execution

    if (!outcome || !['ok', 'warning', 'failed'].includes(outcome.status) || typeof outcome.shortSummary !== 'string')
      throw new Error(`Health check "${check.name}" returned an invalid outcome`)

    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100
    return {
      name: check.name,
      label,
      status: outcome.status,
      shortSummary: outcome.shortSummary,
      ...(outcome.notificationMessage ? { notificationMessage: outcome.notificationMessage } : {}),
      ...(outcome.meta ? { meta: outcome.meta } : {}),
      durationMs,
      checkedAt: new Date().toISOString(),
    }
  }
  catch (err) {
    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100
    const message = err instanceof Error ? err.message : String(err)
    return {
      name: check.name,
      label,
      status: 'failed',
      shortSummary: message,
      notificationMessage: `${label} failed: ${message}`,
      meta: { error: message },
      durationMs,
      checkedAt: new Date().toISOString(),
    }
  }
  finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export class HealthRegistry {
  private registered: HealthCheck[] = []
  private readonly listeners = new Set<HealthStatusChangeListener>()
  private runSequence = 0
  private lastOverallStatus: { sequence: number, status: HealthStatus } | null = null
  private readonly lastCheckStatuses = new Map<string, { sequence: number, status: HealthStatus }>()
  private defaultCacheTtlMs: number
  private readonly reportCache = new Map<string, { report: HealthReport, expiresAt: number }>()
  private readonly inFlight = new Map<string, Promise<HealthReport>>()

  constructor(options: HealthRegistryOptions = {}) {
    this.defaultCacheTtlMs = options.cacheTtlMs ?? 0
  }

  /**
   * Configure the default cache TTL (ms) for `run()` results.
   */
  cacheTtl(ms: number): this {
    this.defaultCacheTtlMs = Math.max(0, ms)
    if (this.defaultCacheTtlMs === 0)
      this.reportCache.clear()
    this.inFlight.clear()
    return this
  }

  /**
   * Set the full list of health checks to run (replaces any previously registered checks).
   */
  checks(list: readonly HealthCheck[]): this {
    this.registered = [...list]
    this.reportCache.clear()
    this.inFlight.clear()
    return this
  }

  /**
   * Register a single health check. If a check with the same `name` already exists,
   * it is replaced in place.
   */
  register(check: HealthCheck): this {
    const idx = this.registered.findIndex(existing => existing.name === check.name)

    if (idx >= 0) {
      this.registered[idx] = check
    }
    else {
      this.registered.push(check)
    }

    this.reportCache.clear()
    this.inFlight.clear()
    return this
  }

  /**
   * Return a copy of all currently registered checks.
   */
  list(): HealthCheck[] {
    return [...this.registered]
  }

  /**
   * Remove all registered checks, status-change listeners, and cached status history.
   */
  clear(): this {
    this.registered = []
    this.listeners.clear()
    this.lastOverallStatus = null
    this.lastCheckStatuses.clear()
    this.reportCache.clear()
    this.inFlight.clear()
    return this
  }

  /**
   * Subscribe to health status transitions (overall or per-check).
   * Returns an unsubscribe function.
   */
  onStatusChange(listener: HealthStatusChangeListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private async executeRun(options: HealthRunOptions, isCurrent: () => boolean): Promise<HealthReport> {
    const startedAt = performance.now()
    const sequence = ++this.runSequence
    const defaultTimeout = options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS
    const onlySet = options.only ? new Set(options.only) : null
    const isSubsetRun = onlySet !== null
    const selected = onlySet
      ? this.registered.filter(check => onlySet.has(check.name))
      : this.registered

    const results = await Promise.all(
      selected.map(check => runCheckWithTimeout(check, check.timeoutMs ?? defaultTimeout)),
    )

    const status = computeOverallStatus(results)
    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100
    const timestamp = new Date().toISOString()
    const report: HealthReport = status === 'failed'
      ? { ok: false, status, timestamp, durationMs, checks: results }
      : { ok: true, status, timestamp, durationMs, checks: results }

    // Superseded runs still answer their original callers but cannot emit stale transitions.
    if (!isCurrent())
      return report

    const changedChecks: HealthStatusChangeEvent['changedChecks'] = []
    for (const result of results) {
      // Timeouts and subsets have independent caches, but publish to the same history.
      const previous = this.lastCheckStatuses.get(result.name)
      if (previous && previous.sequence > sequence) continue

      const prev = previous?.status ?? null

      if (prev !== result.status) {
        changedChecks.push({
          name: result.name,
          previousStatus: prev,
          currentStatus: result.status,
          result,
        })
      }

      this.lastCheckStatuses.set(result.name, { sequence, status: result.status })
    }

    const previousOverall = this.lastOverallStatus?.status ?? null
    // Only update `lastOverallStatus` on full runs so `{ only: [...] }` subset runs
    // never overwrite overall health state or emit false recovery/degradation events.
    const publishOverall = !isSubsetRun && sequence > (this.lastOverallStatus?.sequence ?? 0)
    if (publishOverall)
      this.lastOverallStatus = { sequence, status }

    const overallChanged = publishOverall && previousOverall !== status
    if (overallChanged || changedChecks.length > 0) {
      const event: HealthStatusChangeEvent = {
        previousStatus: previousOverall,
        currentStatus: this.lastOverallStatus?.status ?? status,
        changedChecks,
        report,
      }
      await Promise.allSettled(
        [...this.listeners].map(listener => Promise.resolve().then(() => listener(event))),
      )
    }

    return report
  }

  /**
   * Run all registered checks concurrently (with timeout, error isolation,
   * optional TTL caching, and in-flight promise coalescing) and return a complete {@link HealthReport}.
   */
  async run(options: HealthRunOptions = {}): Promise<HealthReport> {
    // Canonicalize `options.only` against registered check names so arbitrary
    // caller query strings cannot cause unbounded reportCache memory growth.
    let validOnly: string[] | null = null

    if (options.only) {
      const registered = new Set(this.registered.map(c => c.name))
      validOnly = [...new Set(options.only)].filter(name => registered.has(name)).sort()
    }

    const cacheKey = JSON.stringify([options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS, validOnly])
    const cacheTtlMs = options.cacheTtlMs ?? this.defaultCacheTtlMs

    if (!options.fresh && cacheTtlMs > 0) {
      const cached = this.reportCache.get(cacheKey)
      if (cached && Date.now() < cached.expiresAt) {
        return cached.report
      }

      if (cached)
        this.reportCache.delete(cacheKey)
    }

    if (!options.fresh) {
      const existing = this.inFlight.get(cacheKey)
      if (existing) {
        return existing
      }
    }

    // A newer probe invalidates the old result even when this call opts out of caching.
    this.reportCache.delete(cacheKey)
    const isCurrent = (): boolean => this.inFlight.get(cacheKey) === runPromise
    const runPromise = this.executeRun(options, isCurrent).then((report) => {
      if (isCurrent() && cacheTtlMs > 0) {
        const now = Date.now()

        if (!this.reportCache.has(cacheKey) && this.reportCache.size >= 128) {
          for (const [k, entry] of this.reportCache) {
            if (entry.expiresAt <= now || this.reportCache.size >= 128)
              this.reportCache.delete(k)
            if (this.reportCache.size < 128)
              break
          }
        }

        this.reportCache.set(cacheKey, {
          report,
          expiresAt: now + cacheTtlMs,
        })
      }

      return report
    }).finally(() => {
      if (isCurrent()) {
        this.inFlight.delete(cacheKey)
      }
    })

    this.inFlight.set(cacheKey, runPromise)

    return runPromise
  }
}

/** Create an isolated {@link HealthRegistry} instance. */
export function createHealthRegistry(options?: HealthRegistryOptions): HealthRegistry {
  return new HealthRegistry(options)
}

/** Global default health check registry. */
export const Health: HealthRegistry = new HealthRegistry()
