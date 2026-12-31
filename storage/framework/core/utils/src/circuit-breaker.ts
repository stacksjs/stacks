export type CircuitState = 'closed' | 'open' | 'half-open'

export interface CircuitStateChangeEvent {
  name: string
  from: CircuitState
  to: CircuitState
  reason: string
  timestamp: number
}

export interface CircuitBreakerOptions {
  /** Logical identifier for this circuit breaker (default: `'default'`). */
  name?: string
  /** Number of failures required to trip the circuit open (default: `5`). */
  failureThreshold?: number
  /** Duration in ms to keep the circuit open before probing in half-open state (default: `30_000`). */
  resetTimeoutMs?: number
  /** Maximum concurrent probe calls (and required consecutive successes) in half-open state (default: `1`). */
  halfOpenMaxCalls?: number
  /** Optional sliding time window in ms for counting failures in closed state. */
  slidingWindowMs?: number
  /** Random jitter ratio in `[0, 1]` applied to `resetTimeoutMs` to avoid thundering herds (default: `0`). */
  jitterRatio?: number
  /** Predicate deciding whether a thrown error counts as a circuit failure (default: all errors). */
  isFailure?: (error: unknown) => boolean
  /** Callback fired on every state transition. */
  onStateChange?: (event: CircuitStateChangeEvent) => void | Promise<void>
  /** Optional clock provider for deterministic testing (default: `Date.now`). */
  now?: () => number
}

export interface CircuitBreakerMetrics {
  name: string
  state: CircuitState
  totalCalls: number
  successes: number
  failures: number
  rejected: number
  consecutiveFailures: number
  halfOpenSuccesses: number
  lastFailureTime: number | null
  lastSuccessTime: number | null
  openedAt: number | null
  nextAttemptAt: number | null
}

export class CircuitOpenError extends Error {
  readonly breakerName: string
  readonly retryAfterMs: number
  readonly state: CircuitState

  constructor(breakerName: string, retryAfterMs: number, state: CircuitState = 'open') {
    super(`Circuit breaker "${breakerName}" is ${state} (retry after ${Math.max(0, Math.ceil(retryAfterMs))}ms)`)
    this.name = 'CircuitOpenError'
    this.breakerName = breakerName
    this.retryAfterMs = Math.max(0, retryAfterMs)
    this.state = state
  }
}

export interface CircuitBreakerInstance {
  execute: {
    <T>(fn: () => T | Promise<T>): Promise<T>
    <T, F>(fn: () => T | Promise<T>, fallback: (error: unknown) => F | Promise<F>): Promise<T | F>
  }
  state: () => CircuitState
  metrics: () => CircuitBreakerMetrics
  reset: () => void
  forceOpen: () => void
  forceClose: () => void
}

/**
 * Create a production-grade Closed -> Open -> Half-Open circuit breaker.
 */
export function createCircuitBreaker(options: CircuitBreakerOptions = {}): CircuitBreakerInstance {
  const name = options.name ?? 'default'
  const failureThreshold = options.failureThreshold ?? 5
  const resetTimeoutMs = options.resetTimeoutMs ?? 30_000
  const halfOpenMaxCalls = options.halfOpenMaxCalls ?? 1
  const slidingWindowMs = options.slidingWindowMs
  const jitterRatio = options.jitterRatio ?? 0
  const isFailure = options.isFailure ?? (() => true)
  const onStateChange = options.onStateChange
  const clock = options.now ?? Date.now

  if (!Number.isFinite(failureThreshold) || failureThreshold < 1) {
    throw new RangeError('CircuitBreaker failureThreshold must be at least 1')
  }

  if (!Number.isFinite(resetTimeoutMs) || resetTimeoutMs < 0) {
    throw new RangeError('CircuitBreaker resetTimeoutMs must be non-negative')
  }

  if (!Number.isFinite(halfOpenMaxCalls) || halfOpenMaxCalls < 1) {
    throw new RangeError('CircuitBreaker halfOpenMaxCalls must be at least 1')
  }

  if (slidingWindowMs !== undefined && (!Number.isFinite(slidingWindowMs) || slidingWindowMs <= 0)) {
    throw new RangeError('CircuitBreaker slidingWindowMs must be positive')
  }

  if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) {
    throw new RangeError('CircuitBreaker jitterRatio must be between 0 and 1')
  }

  let currentState: CircuitState = 'closed'
  let forcedOpen = false
  let totalCalls = 0
  let successes = 0
  let failures = 0
  let rejected = 0
  let consecutiveFailures = 0
  let halfOpenSuccesses = 0
  let halfOpenInFlight = 0
  let lastFailureTime: number | null = null
  let lastSuccessTime: number | null = null
  let openedAt: number | null = null
  let nextAttemptAt: number | null = null
  let failureTimestamps: number[] = []
  let generation = 0

  function transition(to: CircuitState, reason: string, timestamp: number): void {
    if (currentState === to) return

    const from = currentState
    currentState = to
    // Observers must never turn a completed operation into a failed call.
    if (onStateChange) {
      try {
        void Promise.resolve(onStateChange({ name, from, to, reason, timestamp })).catch(() => {})
      }
      catch {
        // The state change has already committed.
      }
    }
  }

  function computeResetDelay(): number {
    if (jitterRatio === 0 || resetTimeoutMs === 0) return resetTimeoutMs

    const spread = resetTimeoutMs * jitterRatio
    const offset = (Math.random() * 2 - 1) * spread
    return Math.max(0, Math.round(resetTimeoutMs + offset))
  }

  function pruneWindow(nowTs: number): void {
    if (slidingWindowMs === undefined) return

    const cutoff = nowTs - slidingWindowMs

    while (failureTimestamps.length > 0 && failureTimestamps[0]! < cutoff) {
      failureTimestamps.shift()
    }
  }

  function checkHalfOpenTransition(nowTs: number): void {
    if (currentState === 'open' && !forcedOpen && nextAttemptAt !== null && nowTs >= nextAttemptAt) {
      generation++
      halfOpenSuccesses = 0
      halfOpenInFlight = 0
      transition('half-open', 'reset timeout elapsed', nowTs)
    }
  }

  function openCircuit(reason: string, nowTs: number): void {
    generation++
    openedAt = nowTs
    nextAttemptAt = nowTs + computeResetDelay()
    halfOpenSuccesses = 0
    halfOpenInFlight = 0
    transition('open', reason, nowTs)
  }

  function closeCircuit(reason: string, nowTs: number): void {
    generation++
    forcedOpen = false
    consecutiveFailures = 0
    failureTimestamps = []
    halfOpenSuccesses = 0
    halfOpenInFlight = 0
    openedAt = null
    nextAttemptAt = null
    transition('closed', reason, nowTs)
  }

  function state(): CircuitState {
    checkHalfOpenTransition(clock())
    return currentState
  }

  function metrics(): CircuitBreakerMetrics {
    checkHalfOpenTransition(clock())
    return {
      name,
      state: currentState,
      totalCalls,
      successes,
      failures,
      rejected,
      consecutiveFailures,
      halfOpenSuccesses,
      lastFailureTime,
      lastSuccessTime,
      openedAt,
      nextAttemptAt,
    }
  }

  function reset(): void {
    const nowTs = clock()
    totalCalls = 0
    successes = 0
    failures = 0
    rejected = 0
    lastFailureTime = null
    lastSuccessTime = null
    closeCircuit('manual reset', nowTs)
  }

  function forceOpen(): void {
    const nowTs = clock()
    generation++
    forcedOpen = true
    openedAt = nowTs
    nextAttemptAt = null
    halfOpenSuccesses = 0
    halfOpenInFlight = 0
    transition('open', 'forced open', nowTs)
  }

  function forceClose(): void {
    closeCircuit('forced closed', clock())
  }

  function execute<T>(fn: () => T | Promise<T>): Promise<T>
  function execute<T, F>(fn: () => T | Promise<T>, fallback: (error: unknown) => F | Promise<F>): Promise<T | F>
  async function execute<T, F = T>(
    fn: () => T | Promise<T>,
    fallback?: (error: unknown) => F | Promise<F>,
  ): Promise<T | F> {
    const nowTs = clock()
    checkHalfOpenTransition(nowTs)

    if (currentState === 'open') {
      rejected++
      const retryAfter = nextAttemptAt !== null ? Math.max(0, nextAttemptAt - nowTs) : resetTimeoutMs
      const err = new CircuitOpenError(name, retryAfter, 'open')

      if (fallback) {
        return await fallback(err)
      }

      throw err
    }

    const isProbe = currentState === 'half-open'

    if (isProbe) {
      if (halfOpenInFlight + halfOpenSuccesses >= halfOpenMaxCalls) {
        rejected++
        const err = new CircuitOpenError(name, resetTimeoutMs, 'half-open')

        if (fallback) {
          return await fallback(err)
        }

        throw err
      }

      halfOpenInFlight++
    }

    const callGeneration = generation
    totalCalls++

    try {
      const result = await fn()

      if (callGeneration !== generation) {
        return result
      }

      const doneTs = clock()
      successes++
      lastSuccessTime = doneTs

      if (isProbe) {
        halfOpenInFlight = Math.max(0, halfOpenInFlight - 1)

        if (currentState === 'half-open') {
          halfOpenSuccesses++

          if (halfOpenSuccesses >= halfOpenMaxCalls) {
            closeCircuit('half-open probes succeeded', doneTs)
          }
        }
      }
      else if (currentState === 'closed') {
        consecutiveFailures = 0
      }

      return result
    }
    catch (error: unknown) {
      if (callGeneration === generation) {
        const doneTs = clock()

        if (isProbe) {
          halfOpenInFlight = Math.max(0, halfOpenInFlight - 1)
        }

        if (isFailure(error)) {
          failures++
          lastFailureTime = doneTs
          consecutiveFailures++

          if (isProbe && currentState === 'half-open') {
            openCircuit('half-open probe failed', doneTs)
          }
          else if (currentState === 'closed') {
            if (slidingWindowMs !== undefined) {
              pruneWindow(doneTs)
              failureTimestamps.push(doneTs)

              if (failureTimestamps.length >= failureThreshold) {
                openCircuit(`sliding window failure threshold (${failureThreshold}) reached`, doneTs)
              }
            }
            else if (consecutiveFailures >= failureThreshold) {
              openCircuit(`failure threshold (${failureThreshold}) reached`, doneTs)
            }
          }
        }
      }

      if (fallback) {
        return await fallback(error)
      }

      throw error
    }
  }

  return {
    execute,
    state,
    metrics,
    reset,
    forceOpen,
    forceClose,
  }
}

/**
 * Named registry of circuit breakers so subsystems share breaker state by service name.
 */
export class CircuitBreakerRegistry {
  private readonly breakers = new Map<string, CircuitBreakerInstance>()

  for(name: string, options?: Omit<CircuitBreakerOptions, 'name'>): CircuitBreakerInstance {
    let instance = this.breakers.get(name)

    if (!instance) {
      instance = createCircuitBreaker({ ...options, name })
      this.breakers.set(name, instance)
    }

    return instance
  }

  get(name: string): CircuitBreakerInstance | undefined {
    return this.breakers.get(name)
  }

  has(name: string): boolean {
    return this.breakers.has(name)
  }

  delete(name: string): boolean {
    return this.breakers.delete(name)
  }

  clear(): void {
    this.breakers.clear()
  }

  resetAll(): void {
    for (const breaker of this.breakers.values()) {
      breaker.reset()
    }
  }

  names(): string[] {
    return Array.from(this.breakers.keys())
  }

  allMetrics(): Record<string, CircuitBreakerMetrics> {
    const out: Record<string, CircuitBreakerMetrics> = {}

    for (const [name, breaker] of this.breakers.entries()) {
      out[name] = breaker.metrics()
    }

    return out
  }
}

const defaultRegistry = new CircuitBreakerRegistry()

export interface CircuitBreakerFacade {
  create: typeof createCircuitBreaker
  registry: CircuitBreakerRegistry
  for: (name: string, options?: Omit<CircuitBreakerOptions, 'name'>) => CircuitBreakerInstance
  get: (name: string) => CircuitBreakerInstance | undefined
  resetAll: () => void
  clear: () => void
}

export const CircuitBreaker: CircuitBreakerFacade = {
  create: createCircuitBreaker,
  registry: defaultRegistry,
  for(name: string, options?: Omit<CircuitBreakerOptions, 'name'>): CircuitBreakerInstance {
    return defaultRegistry.for(name, options)
  },
  get(name: string): CircuitBreakerInstance | undefined {
    return defaultRegistry.get(name)
  },
  resetAll(): void {
    defaultRegistry.resetAll()
  },
  clear(): void {
    defaultRegistry.clear()
  },
}
