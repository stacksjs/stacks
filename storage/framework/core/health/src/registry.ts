import type {
  HealthCheck,
  HealthCheckOutcome,
  HealthCheckResult,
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

  try {
    const execution = Promise.resolve().then(() => check.run())
    const outcome: HealthCheckOutcome = timeoutMs > 0
      ? await Promise.race([
          execution,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new Error(`Health check "${check.name}" timed out after ${timeoutMs}ms`))
            }, timeoutMs)
          }),
        ])
      : await execution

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
  private lastOverallStatus: HealthStatus | null = null
  private readonly lastCheckStatuses = new Map<string, HealthStatus>()

  /**
   * Set the full list of health checks to run (replaces any previously registered checks).
   */
  checks(list: readonly HealthCheck[]): this {
    this.registered = [...list]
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

  /**
   * Run all registered checks concurrently (with timeout and error isolation)
   * and return a complete {@link HealthReport}.
   */
  async run(options: HealthRunOptions = {}): Promise<HealthReport> {
    const startedAt = performance.now()
    const defaultTimeout = options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS
    const onlySet = options.only ? new Set(options.only) : null
    const selected = onlySet
      ? this.registered.filter(check => onlySet.has(check.name))
      : this.registered

    const results = await Promise.all(
      selected.map(check => runCheckWithTimeout(check, check.timeoutMs ?? defaultTimeout)),
    )

    const status = computeOverallStatus(results)
    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100
    const report: HealthReport = {
      ok: status !== 'failed',
      status,
      timestamp: new Date().toISOString(),
      durationMs,
      checks: results,
    }

    const changedChecks: HealthStatusChangeEvent['changedChecks'] = []
    for (const result of results) {
      const prev = this.lastCheckStatuses.get(result.name) ?? null
      if (prev !== result.status) {
        changedChecks.push({
          name: result.name,
          previousStatus: prev,
          currentStatus: result.status,
          result,
        })
      }
      this.lastCheckStatuses.set(result.name, result.status)
    }

    const previousOverall = this.lastOverallStatus
    this.lastOverallStatus = status

    if (previousOverall !== status || changedChecks.length > 0) {
      const event: HealthStatusChangeEvent = {
        previousStatus: previousOverall,
        currentStatus: status,
        changedChecks,
        report,
      }
      await Promise.allSettled(
        [...this.listeners].map(listener => Promise.resolve().then(() => listener(event))),
      )
    }

    return report
  }
}

/** Create an isolated {@link HealthRegistry} instance. */
export function createHealthRegistry(): HealthRegistry {
  return new HealthRegistry()
}

/** Global default health check registry. */
export const Health = new HealthRegistry()
