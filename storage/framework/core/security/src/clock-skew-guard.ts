/**
 * NTP / GNSS Clock-Skew & Timestamp Freshness Guard.
 *
 * Protects signed webhooks, MAVLink/IoT telemetry, and time-based tokens
 * against stale replays, future-dated timestamps, and drifting edge RTCs.
 */

export interface ClockSkewOptions {
  maxPastSkewMs?: number
  maxFutureSkewMs?: number
  nowMs?: number
}

export interface ClockSkewResult {
  valid: boolean
  skewMs: number
  direction: 'in_bounds' | 'too_old' | 'too_far_future' | 'invalid_timestamp'
  reason?: string
}

export interface ClockDriftStats {
  sampleCount: number
  meanSkewMs: number
  maxAbsSkewMs: number
  exceedsThreshold: boolean
}

export function validateClockSkew(timestampMs: number, options?: ClockSkewOptions): ClockSkewResult {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return {
      valid: false,
      skewMs: 0,
      direction: 'invalid_timestamp',
      reason: 'Timestamp must be a positive finite epoch millisecond value',
    }
  }

  const nowMs = options?.nowMs ?? Date.now()
  if (!Number.isFinite(nowMs) || nowMs <= 0) {
    return {
      valid: false,
      skewMs: 0,
      direction: 'invalid_timestamp',
      reason: 'Reference clock nowMs must be a positive finite epoch millisecond value',
    }
  }

  const rawMaxPast = options?.maxPastSkewMs ?? 30_000
  const rawMaxFuture = options?.maxFutureSkewMs ?? 5_000
  if (!Number.isFinite(rawMaxPast) || rawMaxPast < 0 || !Number.isFinite(rawMaxFuture) || rawMaxFuture < 0) {
    return {
      valid: false,
      skewMs: 0,
      direction: 'invalid_timestamp',
      reason: 'Skew bounds maxPastSkewMs and maxFutureSkewMs must be finite non-negative numbers',
    }
  }

  const maxPast = rawMaxPast
  const maxFuture = rawMaxFuture
  const skewMs = timestampMs - nowMs

  if (skewMs < -maxPast) {
    return {
      valid: false,
      skewMs,
      direction: 'too_old',
      reason: `Timestamp lags reference clock by ${Math.abs(skewMs)} ms (limit ${maxPast} ms)`,
    }
  }

  if (skewMs > maxFuture) {
    return {
      valid: false,
      skewMs,
      direction: 'too_far_future',
      reason: `Timestamp leads reference clock by ${skewMs} ms (limit ${maxFuture} ms)`,
    }
  }

  return { valid: true, skewMs, direction: 'in_bounds' }
}

export function computeClockDriftStats(skewSamplesMs: readonly number[], maxAllowedAbsMs = 5_000): ClockDriftStats {
  const validLimit = Number.isFinite(maxAllowedAbsMs) && maxAllowedAbsMs >= 0

  if (skewSamplesMs.length === 0) {
    return { sampleCount: 0, meanSkewMs: 0, maxAbsSkewMs: 0, exceedsThreshold: !validLimit }
  }

  let sum = 0
  let maxAbs = 0
  let validCount = 0
  let hasInvalidSample = false

  for (const s of skewSamplesMs) {
    if (!Number.isFinite(s)) {
      hasInvalidSample = true
      continue
    }

    sum += s
    validCount += 1
    const abs = Math.abs(s)
    if (abs > maxAbs) maxAbs = abs
  }

  return {
    sampleCount: skewSamplesMs.length,
    meanSkewMs: validCount > 0 ? Number((sum / validCount).toFixed(2)) : 0,
    maxAbsSkewMs: maxAbs,
    exceedsThreshold: hasInvalidSample || !validLimit || maxAbs > maxAllowedAbsMs,
  }
}
