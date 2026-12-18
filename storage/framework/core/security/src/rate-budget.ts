/**
 * Sliding-window per-tenant API & webhook quota tracker emitting standard
 * `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `Retry-After` headers.
 */

export interface QuotaCheckResult {
  allowed: boolean
  limit: number
  remaining: number
  resetEpochSeconds: number
  retryAfterSeconds: number
  headers: Record<string, string>
}

export interface QuotaTracker {
  consume: (bucketKey: string, limit: number, windowSeconds: number, nowMs?: number) => QuotaCheckResult
  reset: (bucketKey?: string) => void
}

export function createQuotaTracker(): QuotaTracker {
  const hits = new Map<string, number[]>()

  return {
    consume(bucketKey: string, limit: number, windowSeconds: number, nowMs = Date.now()): QuotaCheckResult {
      const safeLimit = Math.max(1, Math.floor(limit))
      const windowMs = Math.max(1, Math.floor(windowSeconds)) * 1000
      const cutoff = nowMs - windowMs
      const list = (hits.get(bucketKey) ?? []).filter(ts => ts > cutoff)

      const allowed = list.length < safeLimit
      if (allowed)
        list.push(nowMs)
      hits.set(bucketKey, list)

      const oldest = list[0] ?? nowMs
      const resetMs = oldest + windowMs
      const remaining = Math.max(0, safeLimit - list.length)
      const retryAfterSeconds = allowed ? 0 : Math.max(1, Math.ceil((resetMs - nowMs) / 1000))
      const resetEpochSeconds = Math.ceil(resetMs / 1000)

      return {
        allowed,
        limit: safeLimit,
        remaining,
        resetEpochSeconds,
        retryAfterSeconds,
        headers: {
          'X-RateLimit-Limit': String(safeLimit),
          'X-RateLimit-Remaining': String(remaining),
          'X-RateLimit-Reset': String(resetEpochSeconds),
          ...(retryAfterSeconds > 0 ? { 'Retry-After': String(retryAfterSeconds) } : {}),
        },
      }
    },

    reset(bucketKey?: string): void {
      if (bucketKey)
        hits.delete(bucketKey)
      else
        hits.clear()
    },
  }
}
