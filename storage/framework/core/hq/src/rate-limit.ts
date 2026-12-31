export type MemoryRateLimitResult
  = | { ok: true, remaining: number, retryAfter: 0 }
    | { ok: false, remaining: 0, retryAfter: number }

export interface MemoryRateLimiterOptions {
  /** Maximum distinct keys retained simultaneously. Default 10,000. */
  maxKeys?: number
  now?: () => number
}

export interface MemoryRateLimiter {
  check: (key: string, max: number, windowMs: number) => MemoryRateLimitResult
  reset: () => void
  size: () => number
}

/**
 * Fixed-window in-memory rate limiter with bounded memory under active-key
 * floods: expired windows are swept first, and if the table is still at
 * capacity the oldest inserted key is evicted so memory stays strictly bounded.
 */
export function createMemoryRateLimiter(options: MemoryRateLimiterOptions = {}): MemoryRateLimiter {
  const maxKeys = Math.max(1, options.maxKeys ?? 10_000)
  const clock = options.now ?? (() => Date.now())
  const windows = new Map<string, { count: number, resetAt: number }>()

  function check(key: string, max: number, windowMs: number): MemoryRateLimitResult {
    const now = clock()
    const current = windows.get(key)

    if (!current || current.resetAt <= now) {
      if (windows.size >= maxKeys) {
        for (const [k, entry] of windows) {
          if (entry.resetAt <= now)
            windows.delete(k)
        }

        while (windows.size >= maxKeys) {
          const oldest = windows.keys().next().value
          if (oldest === undefined)
            break

          windows.delete(oldest)
        }
      }

      windows.set(key, { count: 1, resetAt: now + windowMs })
      return { ok: true, remaining: Math.max(0, max - 1), retryAfter: 0 }
    }

    if (current.count >= max)
      return { ok: false, remaining: 0, retryAfter: Math.max(1, Math.ceil((current.resetAt - now) / 1000)) }

    current.count += 1
    return { ok: true, remaining: Math.max(0, max - current.count), retryAfter: 0 }
  }

  return {
    check,
    reset: () => windows.clear(),
    size: () => windows.size,
  }
}
