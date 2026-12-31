/**
 * Sliding-window circuit breaker (`closed` -> `open` -> `half_open`)
 * for protecting outbound weather, NTRIP, FMIS, and control-room HTTP calls.
 */

export type CircuitState = 'closed' | 'open' | 'half_open'

export interface CircuitBreakerOptions {
  name: string
  failureThreshold?: number
  resetTimeoutMs?: number
}

export interface CircuitBreakerSnapshot {
  name: string
  state: CircuitState
  consecutiveFailures: number
  openedAt: string | null
  totalTrips: number
}

export interface CircuitBreaker {
  execute: <T>(operation: () => Promise<T>, fallback?: () => T | Promise<T>) => Promise<T>
  snapshot: () => CircuitBreakerSnapshot
  reset: () => void
}

export function createCircuitBreaker(options: CircuitBreakerOptions): CircuitBreaker {
  const threshold = Math.max(1, options.failureThreshold ?? 3)
  const resetTimeoutMs = Math.max(1_000, options.resetTimeoutMs ?? 60_000)

  let state: CircuitState = 'closed'
  let consecutiveFailures = 0
  let openedAtMs: number | null = null
  let totalTrips = 0

  function currentState(nowMs = Date.now()): CircuitState {
    if (state === 'open' && openedAtMs !== null && nowMs - openedAtMs >= resetTimeoutMs)
      return 'half_open'

    return state
  }

  async function execute<T>(operation: () => Promise<T>, fallback?: () => T | Promise<T>): Promise<T> {
    const nowMs = Date.now()
    const live = currentState(nowMs)

    if (live === 'open') {
      if (fallback)
        return await fallback()

      throw new Error(`Circuit breaker "${options.name}" is open.`)
    }

    state = live

    try {
      const value = await operation()
      consecutiveFailures = 0
      state = 'closed'
      openedAtMs = null
      return value
    }
    catch (error) {
      consecutiveFailures += 1

      if (consecutiveFailures >= threshold || live === 'half_open') {
        state = 'open'
        openedAtMs = Date.now()
        totalTrips += 1
      }

      if (fallback)
        return await fallback()

      throw error
    }
  }

  function snapshot(): CircuitBreakerSnapshot {
    return {
      name: options.name,
      state: currentState(),
      consecutiveFailures,
      openedAt: openedAtMs !== null ? new Date(openedAtMs).toISOString() : null,
      totalTrips,
    }
  }

  function reset(): void {
    state = 'closed'
    consecutiveFailures = 0
    openedAtMs = null
  }

  return { execute, snapshot, reset }
}
