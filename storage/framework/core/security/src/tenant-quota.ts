export interface QuotaDimensionPolicy {
  limit: number
  windowSeconds: number
  softWarnRatio?: number
  burstMultiplier?: number
}

export interface QuotaConsumptionResult {
  allowed: boolean
  throttled: boolean
  softWarn: boolean
  dimension: string
  tenantId: string
  used: number
  limit: number
  effectiveLimit: number
  remaining: number
  resetAtEpochSec: number
  retryAfterSeconds: number
  headers: Record<string, string>
}

interface QuotaWindowState {
  windowStartSec: number
  used: number
}

export interface TenantQuotaGuard {
  consume: (tenantId: string, dimension: string, amount?: number, nowMs?: number) => QuotaConsumptionResult
  snapshot: (tenantId: string, nowMs?: number) => Record<string, { used: number, limit: number, remaining: number, utilizationPct: number }>
  getThrottledTotal: () => number
}

export function createTenantQuotaGuard(
  policies: Record<string, QuotaDimensionPolicy>,
  options: { maxBuckets?: number } = {},
): TenantQuotaGuard {
  for (const [dim, policy] of Object.entries(policies)) {
    if (!Number.isFinite(policy.windowSeconds) || policy.windowSeconds <= 0) {
      throw new RangeError(`Quota policy "${dim}" requires a positive finite windowSeconds`)
    }

    if (!Number.isFinite(policy.limit) || policy.limit < 0) {
      throw new RangeError(`Quota policy "${dim}" requires a non-negative finite limit`)
    }
  }

  const maxBuckets = Math.max(100, Math.floor(options.maxBuckets ?? 20_000))
  const buckets = new Map<string, QuotaWindowState & { windowSeconds: number }>()
  let throttledTotal = 0

  function bucketKey(tenantId: string, dimension: string): string {
    return JSON.stringify([tenantId, dimension])
  }

  function pruneStale(nowSec: number): void {
    for (const [k, st] of buckets.entries()) {
      if (st.windowStartSec + st.windowSeconds <= nowSec) {
        buckets.delete(k)
      }
    }

    while (buckets.size >= maxBuckets) {
      const oldest = buckets.keys().next().value
      if (oldest === undefined) break

      buckets.delete(oldest)
    }
  }

  function consume(tenantId: string, dimension: string, amount = 1, nowMs = Date.now()): QuotaConsumptionResult {
    const policy = Object.prototype.hasOwnProperty.call(policies, dimension) ? policies[dimension] : undefined
    if (!policy) {
      throw new Error(`Unknown quota dimension: ${dimension}`)
    }

    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
      throw new RangeError(`Invalid quota amount: ${String(amount)}`)
    }

    const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now()
    const nowSec = Math.floor(safeNowMs / 1000)
    const windowStartSec = Math.floor(nowSec / policy.windowSeconds) * policy.windowSeconds
    const resetAtEpochSec = windowStartSec + policy.windowSeconds
    if (buckets.size >= maxBuckets)
      pruneStale(nowSec)
    const key = bucketKey(tenantId, dimension)
    const existing = buckets.get(key)
    const state: QuotaWindowState & { windowSeconds: number } = existing && existing.windowStartSec === windowStartSec
      ? existing
      : { windowStartSec, used: 0, windowSeconds: policy.windowSeconds }

    const effectiveLimit = Math.floor(policy.limit * (policy.burstMultiplier ?? 1))
    const softWarnThreshold = Math.floor(policy.limit * (policy.softWarnRatio ?? 0.8))
    const nextUsed = state.used + Math.max(0, amount)

    if (nextUsed > effectiveLimit) {
      throttledTotal += 1
      const retryAfterSeconds = Math.max(1, resetAtEpochSec - nowSec)
      const remaining = Math.max(0, effectiveLimit - state.used)
      return {
        allowed: false,
        throttled: true,
        softWarn: true,
        dimension,
        tenantId,
        used: state.used,
        limit: policy.limit,
        effectiveLimit,
        remaining,
        resetAtEpochSec,
        retryAfterSeconds,
        headers: {
          'X-Quota-Dimension': dimension,
          'X-Quota-Limit': String(effectiveLimit),
          'X-Quota-Remaining': String(remaining),
          'X-Quota-Reset': String(resetAtEpochSec),
          'Retry-After': String(retryAfterSeconds),
        },
      }
    }

    state.used = nextUsed
    buckets.set(key, state)
    const remaining = Math.max(0, effectiveLimit - state.used)
    const softWarn = state.used >= softWarnThreshold

    return {
      allowed: true,
      throttled: false,
      softWarn,
      dimension,
      tenantId,
      used: state.used,
      limit: policy.limit,
      effectiveLimit,
      remaining,
      resetAtEpochSec,
      retryAfterSeconds: 0,
      headers: {
        'X-Quota-Dimension': dimension,
        'X-Quota-Limit': String(effectiveLimit),
        'X-Quota-Remaining': String(remaining),
        'X-Quota-Reset': String(resetAtEpochSec),
      },
    }
  }

  function snapshot(tenantId: string, nowMs = Date.now()): Record<string, { used: number, limit: number, remaining: number, utilizationPct: number }> {
    const nowSec = Math.floor(nowMs / 1000)
    const out: Record<string, { used: number, limit: number, remaining: number, utilizationPct: number }> = {}

    for (const [dimension, policy] of Object.entries(policies)) {
      const windowStartSec = Math.floor(nowSec / policy.windowSeconds) * policy.windowSeconds
      const state = buckets.get(bucketKey(tenantId, dimension))
      const used = state && state.windowStartSec === windowStartSec ? state.used : 0
      const effectiveLimit = Math.floor(policy.limit * (policy.burstMultiplier ?? 1))
      const remaining = Math.max(0, effectiveLimit - used)
      out[dimension] = {
        used,
        limit: effectiveLimit,
        remaining,
        utilizationPct: effectiveLimit > 0 ? Math.round((used / effectiveLimit) * 1000) / 10 : 0,
      }
    }

    return out
  }

  return {
    consume,
    snapshot,
    getThrottledTotal: () => throttledTotal,
  }
}
