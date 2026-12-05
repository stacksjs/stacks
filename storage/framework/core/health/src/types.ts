export type HealthStatus = 'ok' | 'warning' | 'failed'

export interface HealthCheckOutcome {
  status: HealthStatus
  shortSummary: string
  notificationMessage?: string
  meta?: Record<string, unknown>
}

export interface HealthCheckResult extends HealthCheckOutcome {
  name: string
  label: string
  durationMs: number
  checkedAt: string
}

export interface HealthCheckRunContext {
  timeoutMs?: number
  signal?: AbortSignal
}

export interface HealthCheck {
  name: string
  label?: string
  timeoutMs?: number
  run: (context?: HealthCheckRunContext) => Promise<HealthCheckOutcome> | HealthCheckOutcome
}

export interface HealthReport {
  ok: boolean
  status: HealthStatus
  timestamp: string
  durationMs: number
  checks: HealthCheckResult[]
}

export interface HealthRunOptions {
  /** Per-check timeout in milliseconds (default: 5000). */
  timeoutMs?: number
  /** Run only checks matching these names. */
  only?: readonly string[]
  /**
   * Optional cache TTL in milliseconds for reusing a recent report
   * (prevents `/health` DoS amplification). Defaults to the registry's
   * configured `cacheTtlMs` (0 / disabled).
   */
  cacheTtlMs?: number
  /** Bypass any cached report and execute checks fresh. */
  fresh?: boolean
}

export interface HealthRegistryOptions {
  /** Default cache TTL in milliseconds for `run()` results (default: 0 / disabled). */
  cacheTtlMs?: number
}

export interface HealthStatusChangeEvent {
  previousStatus: HealthStatus | null
  currentStatus: HealthStatus
  changedChecks: Array<{
    name: string
    previousStatus: HealthStatus | null
    currentStatus: HealthStatus
    result: HealthCheckResult
  }>
  report: HealthReport
}

export type HealthStatusChangeListener = (event: HealthStatusChangeEvent) => void | Promise<void>

/** Helper builders for creating `HealthCheckOutcome` objects. */
export const HealthResult = {
  ok(shortSummary = 'OK', meta?: Record<string, unknown>): HealthCheckOutcome {
    return { status: 'ok', shortSummary, ...(meta ? { meta } : {}) }
  },
  warning(shortSummary: string, meta?: Record<string, unknown>, notificationMessage?: string): HealthCheckOutcome {
    return {
      status: 'warning',
      shortSummary,
      ...(notificationMessage ? { notificationMessage } : {}),
      ...(meta ? { meta } : {}),
    }
  },
  failed(shortSummary: string, meta?: Record<string, unknown>, notificationMessage?: string): HealthCheckOutcome {
    return {
      status: 'failed',
      shortSummary,
      ...(notificationMessage ? { notificationMessage } : {}),
      ...(meta ? { meta } : {}),
    }
  },
}
