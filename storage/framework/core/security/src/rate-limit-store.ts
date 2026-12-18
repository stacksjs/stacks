import type { SqliteKvStore } from './sqlite-store'

/**
 * Crash-Safe SQLite Sliding-Window Rate Limiter backed by `SqliteKvStore`.
 *
 * Survives process restarts and rolling deploys so abused API keys or IPs
 * cannot reset their rate window by triggering or waiting for a restart.
 */

export interface PersistentRateLimitResult {
  allowed: boolean
  limit: number
  remaining: number
  resetEpochSec: number
  retryAfterSeconds: number
  headers: Record<string, string>
}

export function createPersistentRateLimiter(
  kv: SqliteKvStore,
  options: { namespace?: string } = {},
) {
  const namespace = options.namespace ?? 'persistent_rate_limits'

  return {
    consume(
      bucketKey: string,
      limit: number,
      windowSeconds: number = 60,
      nowMs: number = Date.now(),
    ): PersistentRateLimitResult {
      const safeLimit = Math.max(1, Math.floor(limit))
      const safeWinSec = Math.max(1, Math.floor(windowSeconds))
      const windowMs = safeWinSec * 1000
      const cleanKey = bucketKey.trim().slice(0, 120)

      const existing = kv.get<number[]>(namespace, cleanKey, nowMs) ?? []
      const active = existing.filter(ts => ts > nowMs - windowMs)
      const allowed = active.length < safeLimit

      if (allowed)
        active.push(nowMs)

      kv.set(namespace, cleanKey, active, safeWinSec + 5, nowMs)

      const remaining = Math.max(0, safeLimit - active.length)
      const oldest = active[0] ?? nowMs
      const resetEpochSec = Math.ceil((oldest + windowMs) / 1000)
      const retryAfterSeconds = allowed ? 0 : Math.max(1, resetEpochSec - Math.floor(nowMs / 1000))

      const headers: Record<string, string> = {
        'X-RateLimit-Limit': String(safeLimit),
        'X-RateLimit-Remaining': String(remaining),
        'X-RateLimit-Reset': String(resetEpochSec),
      }
      if (!allowed)
        headers['Retry-After'] = String(retryAfterSeconds)

      return {
        allowed,
        limit: safeLimit,
        remaining,
        resetEpochSec,
        retryAfterSeconds,
        headers,
      }
    },

    reset(bucketKey: string): void {
      kv.delete(namespace, bucketKey.trim().slice(0, 120))
    },
  }
}
