/**
 * Kitchen operational controls: temporary order pauses, dynamic busy-mode
 * prep time bumps, and unacknowledged incoming order escalation checks.
 */

export interface KitchenStatusSnapshot {
  basePrepMinutes: number
  busyBumpMinutes: number
  pausedUntilIso: string | null
  activeOrderCount: number
}

export type KitchenBusyLevel = 'normal' | 'busy' | 'slammed'

export type EffectiveKitchenTiming =
  | {
    paused: true
    pausedUntilIso: string
    effectivePrepMinutes: number
    busyLevel: KitchenBusyLevel
  }
  | {
    paused: false
    pausedUntilIso: null
    effectivePrepMinutes: number
    busyLevel: KitchenBusyLevel
  }

export interface EvaluateKitchenTimingOptions {
  now?: Date
  autoQueueThreshold?: number
  minutesPerQueuedOrder?: number
  maxPrepMinutes?: number
}

export interface UnacknowledgedOrderEscalationInput {
  placedAtIso: string
  acknowledgedAtIso?: string | null
  now?: Date
  thresholdSeconds?: number
}

export interface UnacknowledgedOrderEscalationResult {
  escalate: boolean
  elapsedSeconds: number
}

/**
 * Whether a kitchen is currently paused for new orders.
 */
export function isKitchenPaused(pausedUntilIso: string | null | undefined, now: Date = new Date()): boolean {
  if (!pausedUntilIso)
    return false

  const until = Date.parse(pausedUntilIso)
  return Number.isFinite(until) && until > now.getTime()
}

/**
 * Compute effective prep minutes from base prep time, explicit merchant busy
 * bump (+10 / +20 min), and optional automatic queue-pressure adjustment.
 */
export function evaluateKitchenTiming(
  snapshot: KitchenStatusSnapshot,
  opts: EvaluateKitchenTimingOptions = {},
): EffectiveKitchenTiming {
  const now = opts.now ?? new Date()
  const paused = isKitchenPaused(snapshot.pausedUntilIso, now)
  const base = Math.max(5, Math.round(snapshot.basePrepMinutes || 15))
  const manualBump = Math.max(0, Math.min(90, Math.round(snapshot.busyBumpMinutes || 0)))
  const threshold = opts.autoQueueThreshold ?? 6
  const perQueued = opts.minutesPerQueuedOrder ?? 2
  const maxPrep = opts.maxPrepMinutes ?? 120

  const overflow = Math.max(0, Math.trunc(snapshot.activeOrderCount) - threshold)
  const queueBump = overflow * perQueued
  const effectivePrepMinutes = Math.min(maxPrep, base + manualBump + queueBump)
  const totalBump = manualBump + queueBump
  const busyLevel: KitchenBusyLevel = totalBump >= 20
    ? 'slammed'
    : totalBump >= 10
      ? 'busy'
      : 'normal'

  if (paused && snapshot.pausedUntilIso) {
    return {
      paused: true,
      pausedUntilIso: snapshot.pausedUntilIso,
      effectivePrepMinutes,
      busyLevel,
    }
  }

  return {
    paused: false,
    pausedUntilIso: null,
    effectivePrepMinutes,
    busyLevel,
  }
}

/**
 * Compute an ISO timestamp for a merchant pause button (15m, 30m, 60m, etc.).
 */
export function pauseUntilForMinutes(minutes: number, now: Date = new Date()): string {
  const clamped = Math.max(1, Math.min(24 * 60, Math.round(minutes)))
  return new Date(now.getTime() + clamped * 60_000).toISOString()
}

/**
 * Whether a paid incoming `PENDING` order has waited too long without kitchen
 * acknowledgement and needs escalation (push/SMS/auto-cancel alert).
 */
export function shouldEscalateUnacknowledgedOrder(
  input: UnacknowledgedOrderEscalationInput,
): UnacknowledgedOrderEscalationResult {
  if (input.acknowledgedAtIso)
    return { escalate: false, elapsedSeconds: 0 }

  const placedMs = Date.parse(input.placedAtIso)
  const nowMs = (input.now ?? new Date()).getTime()
  if (!Number.isFinite(placedMs))
    return { escalate: false, elapsedSeconds: 0 }

  const elapsedSeconds = Math.max(0, Math.floor((nowMs - placedMs) / 1000))
  const threshold = Math.max(30, Math.round(input.thresholdSeconds ?? 180))
  return { escalate: elapsedSeconds >= threshold, elapsedSeconds }
}
