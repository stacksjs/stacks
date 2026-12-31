/**
 * Latency-Adaptive Concurrency Shedder (Little's Law / Vegas Gradient).
 *
 * Dynamically expands or contracts the in-flight concurrency limit based on
 * EWMA observed latency compared to a baseline latency target, shedding
 * overload early before queues saturate memory or time out.
 */

export interface AdaptiveShedderOptions {
  minLimit?: number
  maxLimit?: number
  initialLimit?: number
  targetLatencyMs?: number
  ewmaAlpha?: number
}

export interface AdaptiveShedderSnapshot {
  limit: number
  inFlight: number
  ewmaLatencyMs: number
  targetLatencyMs: number
  acceptedCount: number
  shedCount: number
}

export interface AdaptiveShedder {
  tryAcquire: () => { admitted: boolean, release?: (latencyMs: number, failed?: boolean) => void, snapshot: AdaptiveShedderSnapshot }
  snapshot: () => AdaptiveShedderSnapshot
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function createAdaptiveShedder(options?: AdaptiveShedderOptions): AdaptiveShedder {
  const minLimit = Math.max(1, finiteOr(options?.minLimit, 4))
  const maxLimit = Math.max(minLimit, finiteOr(options?.maxLimit, 128))
  let limit = Math.min(maxLimit, Math.max(minLimit, finiteOr(options?.initialLimit, 16)))
  const targetLatencyMs = Math.max(1, finiteOr(options?.targetLatencyMs, 120))
  const alpha = Math.min(0.9, Math.max(0.05, finiteOr(options?.ewmaAlpha, 0.25)))

  let inFlight = 0
  let ewmaLatencyMs = targetLatencyMs
  let acceptedCount = 0
  let shedCount = 0

  function snapshot(): AdaptiveShedderSnapshot {
    return {
      limit: Math.round(limit),
      inFlight,
      ewmaLatencyMs: Number(ewmaLatencyMs.toFixed(2)),
      targetLatencyMs,
      acceptedCount,
      shedCount,
    }
  }

  function tryAcquire(): { admitted: boolean, release?: (latencyMs: number, failed?: boolean) => void, snapshot: AdaptiveShedderSnapshot } {
    if (inFlight >= Math.round(limit)) {
      shedCount += 1
      return { admitted: false, snapshot: snapshot() }
    }

    inFlight += 1
    acceptedCount += 1
    let released = false

    const release = (latencyMs: number, failed?: boolean): void => {
      if (released) return

      released = true
      inFlight = Math.max(0, inFlight - 1)
      const invalidLatency = !Number.isFinite(latencyMs) || latencyMs < 0
      const safeLatency = invalidLatency ? targetLatencyMs * 2 : Math.max(0.1, latencyMs)
      ewmaLatencyMs = alpha * safeLatency + (1 - alpha) * ewmaLatencyMs

      if (failed || invalidLatency || ewmaLatencyMs > targetLatencyMs * 1.5) {
        // Multiplicative decrease under congestion, upstream errors, or invalid telemetry
        limit = Math.max(minLimit, limit * 0.75)
      }
      else if (ewmaLatencyMs <= targetLatencyMs) {
        // Additive increase while latency remains healthy
        limit = Math.min(maxLimit, limit + 1)
      }
    }

    return { admitted: true, release, snapshot: snapshot() }
  }

  return {
    tryAcquire,
    snapshot,
  }
}
