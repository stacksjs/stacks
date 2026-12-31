import type {
  HealthCheckResult,
  HealthReport,
  HealthStatus,
  HealthStatusChangeEvent,
  OpenHealthCheckName,
} from '../types'
import { Health, type HealthRegistry } from '../registry'

export type HealthNotificationSeverity = 'warning' | 'failed' | 'recovered'

export interface HealthNotificationPayloadBase {
  checkName: OpenHealthCheckName
  label: string
  summary: string
  message: string
  channels: string[]
  result: HealthCheckResult
  report: HealthReport
  timestamp: string
}

export type HealthNotificationPayload
  = | (HealthNotificationPayloadBase & {
      severity: 'warning'
      previousStatus: HealthStatus | null
      currentStatus: 'warning'
    })
    | (HealthNotificationPayloadBase & {
      severity: 'failed'
      previousStatus: HealthStatus | null
      currentStatus: 'failed'
    })
    | (HealthNotificationPayloadBase & {
      severity: 'recovered'
      previousStatus: 'warning' | 'failed'
      currentStatus: 'ok'
    })

export type HealthNotifyCallback = (payload: HealthNotificationPayload) => void | Promise<void>

export interface HealthNotifierOptions {
  /** Delivery channels associated with emitted alerts (default: `['log']`). */
  channels?: readonly string[]
  /** Minimum minutes between repeated non-recovery alerts for the same check (default: `60`). */
  throttleMinutes?: number
  /** Whether to dispatch recovery alerts when a check returns to `'ok'` (default: `true`). */
  notifyOnRecovery?: boolean
  /** Custom alert dispatcher invoked for each non-throttled alert. */
  notify?: HealthNotifyCallback
  /** Optional clock provider returning epoch milliseconds (for deterministic tests). */
  now?: () => number
}

function defaultNotify(payload: HealthNotificationPayload): void {
  const prefix = `[health:${payload.severity}] ${payload.label} (${payload.checkName})`

  if (payload.severity === 'recovered') {
    // eslint-disable-next-line no-console
    console.info(`${prefix}: ${payload.message}`)
  }
  else {
    console.warn(`${prefix}: ${payload.message}`)
  }
}

function buildNotificationMessage(
  severity: HealthNotificationSeverity,
  result: HealthCheckResult,
  previousStatus: HealthStatus | null,
): string {
  if (severity === 'recovered') {
    return `${result.label} recovered from ${previousStatus ?? 'degraded'} to ok: ${result.shortSummary}`
  }

  if (result.notificationMessage) {
    return result.notificationMessage
  }

  return `${result.label} is ${result.status}: ${result.shortSummary}`
}

/**
 * Health check alert notifier with per-check throttle cooldown and recovery notifications.
 */
export class HealthNotifier {
  private readonly channels: string[]
  private readonly throttleMs: number
  private readonly notifyOnRecovery: boolean
  private readonly notifyFn: HealthNotifyCallback
  private readonly nowFn: () => number
  private readonly lastAlertAt = new Map<string, { time: number }>()

  constructor(options: HealthNotifierOptions = {}) {
    this.channels = options.channels && options.channels.length > 0
      ? [...options.channels]
      : ['log']
    const throttleMinutes = options.throttleMinutes ?? 60
    this.throttleMs = Math.max(0, throttleMinutes) * 60_000
    this.notifyOnRecovery = options.notifyOnRecovery ?? true
    this.notifyFn = options.notify ?? defaultNotify
    this.nowFn = options.now ?? (() => Date.now())
  }

  /**
   * Check whether a given health check is currently inside its alert throttle window.
   */
  isThrottled(checkName: OpenHealthCheckName): boolean {
    if (this.throttleMs <= 0)
      return false

    const last = this.lastAlertAt.get(checkName)
    if (last === undefined)
      return false

    return (this.nowFn() - last.time) < this.throttleMs
  }

  /**
   * Clear throttle state for a specific check or all checks.
   */
  resetThrottle(checkName?: OpenHealthCheckName): void {
    if (checkName !== undefined) {
      this.lastAlertAt.delete(checkName)
    }
    else {
      this.lastAlertAt.clear()
    }
  }

  /**
   * Process a `HealthStatusChangeEvent` from `Health.onStatusChange(...)`,
   * dispatching non-throttled alerts for degraded checks and recoveries.
   *
   * Returns the list of payloads that were actually dispatched.
   */
  async handleStatusChange(event: HealthStatusChangeEvent): Promise<HealthNotificationPayload[]> {
    const dispatched: HealthNotificationPayload[] = []

    for (const change of event.changedChecks) {
      const base: HealthNotificationPayloadBase = {
        checkName: change.name,
        label: change.result.label,
        summary: change.result.shortSummary,
        message: '',
        channels: [...this.channels],
        result: change.result,
        report: event.report,
        timestamp: event.report.timestamp,
      }

      let payload: HealthNotificationPayload | null = null

      if (change.currentStatus === 'warning') {
        if (this.isThrottled(change.name))
          continue

        payload = {
          ...base,
          severity: 'warning',
          previousStatus: change.previousStatus,
          currentStatus: 'warning',
          message: buildNotificationMessage('warning', change.result, change.previousStatus),
        }
      }
      else if (change.currentStatus === 'failed') {
        if (this.isThrottled(change.name))
          continue

        payload = {
          ...base,
          severity: 'failed',
          previousStatus: change.previousStatus,
          currentStatus: 'failed',
          message: buildNotificationMessage('failed', change.result, change.previousStatus),
        }
      }
      else if (
        change.currentStatus === 'ok'
        && (change.previousStatus === 'warning' || change.previousStatus === 'failed')
        && this.notifyOnRecovery
      ) {
        payload = {
          ...base,
          severity: 'recovered',
          previousStatus: change.previousStatus,
          currentStatus: 'ok',
          message: buildNotificationMessage('recovered', change.result, change.previousStatus),
        }
      }

      if (!payload)
        continue

      // Reserve the cooldown during delivery, but never erase a newer attempt.
      const reservation = payload.severity === 'recovered' ? undefined : { time: this.nowFn() }
      if (reservation)
        this.lastAlertAt.set(change.name, reservation)

      try {
        await this.notifyFn(payload)
        dispatched.push(payload)
      }
      catch {
        if (reservation && this.lastAlertAt.get(change.name) === reservation)
          this.lastAlertAt.delete(change.name)
      }
    }

    return dispatched
  }

  /**
   * Attach this notifier to a `HealthRegistry` (defaults to the global `Health` registry)
   * via `onStatusChange`. Returns the unsubscribe function.
   */
  attach(registry: HealthRegistry = Health): () => void {
    return registry.onStatusChange(async (event) => {
      await this.handleStatusChange(event)
    })
  }
}

/**
 * Create a {@link HealthNotifier} for alerting on health status transitions.
 */
export function createHealthNotifier(options: HealthNotifierOptions = {}): HealthNotifier {
  return new HealthNotifier(options)
}
