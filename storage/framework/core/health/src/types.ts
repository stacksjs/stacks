export type HealthStatus = 'ok' | 'warning' | 'failed'

/**
 * Augmentation target for named health checks registered by the application.
 * Augment via `declare module '@stacksjs/health' { interface HealthChecks { database: true } }`
 * to get autocomplete on `Health.run({ only: [...] })` with zero codegen.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface HealthChecks {}

/** Narrowed union of declared health check names, or `string` when unaugmented. */
export type HealthCheckName = keyof HealthChecks extends never
  ? string
  : keyof HealthChecks & string

/** Open health check name union: autocompletes declared names while allowing dynamic checks. */
// eslint-disable-next-line ts/no-empty-object-type
export type OpenHealthCheckName = (keyof HealthChecks & string) | (string & {})

export interface HealthCheckOutcome<TStatus extends HealthStatus = HealthStatus> {
  status: TStatus
  shortSummary: string
  notificationMessage?: string
  meta?: Record<string, unknown>
}

export interface HealthCheckResult<TStatus extends HealthStatus = HealthStatus> extends HealthCheckOutcome<TStatus> {
  name: OpenHealthCheckName
  label: string
  durationMs: number
  checkedAt: string
}

export interface HealthCheckRunContext {
  timeoutMs?: number
  signal?: AbortSignal
}

export interface HealthCheck {
  name: OpenHealthCheckName
  label?: string
  timeoutMs?: number
  run: (context?: HealthCheckRunContext) => Promise<HealthCheckOutcome> | HealthCheckOutcome
}

export type HealthReport =
  | {
    ok: true
    status: 'ok' | 'warning'
    timestamp: string
    durationMs: number
    checks: HealthCheckResult[]
  }
  | {
    ok: false
    status: 'failed'
    timestamp: string
    durationMs: number
    checks: HealthCheckResult[]
  }

export interface HealthRunOptions {
  /** Per-check timeout in milliseconds (default: 5000). */
  timeoutMs?: number
  /** Run only checks matching these names. */
  only?: readonly OpenHealthCheckName[]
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

export interface HealthCheckChange {
  name: OpenHealthCheckName
  previousStatus: HealthStatus | null
  currentStatus: HealthStatus
  result: HealthCheckResult
}

export interface HealthStatusChangeEvent {
  previousStatus: HealthStatus | null
  currentStatus: HealthStatus
  changedChecks: HealthCheckChange[]
  report: HealthReport
}

export type HealthStatusChangeListener = (event: HealthStatusChangeEvent) => void | Promise<void>

/** Helper builders for creating `HealthCheckOutcome` objects. */
export const HealthResult = {
  ok(shortSummary = 'OK', meta?: Record<string, unknown>): HealthCheckOutcome<'ok'> {
    return { status: 'ok', shortSummary, ...(meta ? { meta } : {}) }
  },
  warning(shortSummary: string, meta?: Record<string, unknown>, notificationMessage?: string): HealthCheckOutcome<'warning'> {
    return {
      status: 'warning',
      shortSummary,
      ...(notificationMessage ? { notificationMessage } : {}),
      ...(meta ? { meta } : {}),
    }
  },
  failed(shortSummary: string, meta?: Record<string, unknown>, notificationMessage?: string): HealthCheckOutcome<'failed'> {
    return {
      status: 'failed',
      shortSummary,
      ...(notificationMessage ? { notificationMessage } : {}),
      ...(meta ? { meta } : {}),
    }
  },
}
