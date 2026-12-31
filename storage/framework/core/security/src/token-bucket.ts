import type { SqliteKvStore } from './sqlite-store'

/**
 * Burst-Tolerant Persistent Token-Bucket Rate Limiter backed by `SqliteKvStore`.
 *
 * Ideal for edge/IoT telemetry streams that send legitimate short bursts
 * (e.g. post-flight sensor dumps) while capping sustained average throughput.
 */

interface BucketState {
  tokens: number
  lastRefillMs: number
}

export interface TokenBucketResult {
  allowed: boolean
  tokensRemaining: number
  retryAfterSeconds: number
}

export function createPersistentTokenBucket(
  kv: SqliteKvStore,
  options: { namespace?: string } = {},
) {
  const namespace = options.namespace ?? 'persistent_token_buckets'

  return {
    take(
      key: string,
      config: { capacity: number, refillPerSecond: number, cost?: number },
      nowMs: number = Date.now(),
    ): TokenBucketResult {
      const cap = Math.max(1, Number(config.capacity))
      const rate = Math.max(0.01, Number(config.refillPerSecond))
      const cost = Math.max(1, Number(config.cost ?? 1))
      const cleanKey = key.trim().slice(0, 120)

      const prev = kv.get<BucketState>(namespace, cleanKey, nowMs)
      let tokens = cap

      if (prev) {
        const elapsedSec = Math.max(0, (nowMs - prev.lastRefillMs) / 1000)
        tokens = Math.min(cap, prev.tokens + elapsedSec * rate)
      }

      const ttlSeconds = Math.max(60, Math.ceil(cap / rate) + 60)

      if (tokens >= cost) {
        tokens -= cost
        kv.set(namespace, cleanKey, { tokens, lastRefillMs: nowMs } satisfies BucketState, ttlSeconds, nowMs)
        return {
          allowed: true,
          tokensRemaining: Number(tokens.toFixed(2)),
          retryAfterSeconds: 0,
        }
      }

      kv.set(namespace, cleanKey, { tokens, lastRefillMs: nowMs } satisfies BucketState, ttlSeconds, nowMs)
      const deficit = cost - tokens
      return {
        allowed: false,
        tokensRemaining: Number(tokens.toFixed(2)),
        retryAfterSeconds: Math.max(1, Math.ceil(deficit / rate)),
      }
    },
  }
}
