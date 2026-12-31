export interface FaultContext {
  target: string
  url?: string
  method?: string
  input?: RequestInfo | URL
  init?: RequestInit
  metadata?: Record<string, unknown>
  attempt: number
}

export type FaultMatcher = string | RegExp | ((ctx: FaultContext) => boolean)

export interface FaultRuleOptions {
  /** Optional unique identifier (auto-generated if omitted). */
  id?: string
  /** Fault target boundary: `'fetch'`, `'db'`, `'cache'`, `'queue'`, `'custom'`, etc. Defaults to `'fetch'`. */
  target?: 'fetch' | 'custom' | string
  /** Substring, RegExp, or predicate deciding whether this rule applies. */
  match?: FaultMatcher
  /** Fixed artificial delay in milliseconds. */
  latencyMs?: number
  /** Additional random jitter in `[0, jitterMs]` milliseconds. */
  jitterMs?: number
  /**
   * Probability of failing in `[0, 1]`.
   * Defaults to `1` when `status` or `error` is configured, otherwise `0` (latency-only rule).
   */
  errorRate?: number
  /** Synthetic HTTP status code returned by fetch faults (e.g. `503`, `429`). */
  status?: number
  /** Optional body for synthetic HTTP responses when `status` is set. */
  body?: string | Record<string, unknown>
  /** Optional headers for synthetic HTTP responses when `status` is set. */
  headers?: Record<string, string>
  /** Error to throw when fault triggers (instance, message string, or factory). */
  error?: Error | string | ((ctx: FaultContext) => Error)
  /** Maximum number of matching calls this rule will affect before expiring. */
  times?: number
  /** Deterministic PRNG seed for reproducible chaos tests in CI. */
  seed?: number
}

export interface FaultHandle {
  readonly id: string
  hits: () => number
  failures: () => number
  remove: () => void
}

export interface FaultRuleSummary {
  id: string
  target: string
  hits: number
  failures: number
  remaining: number | null
}

export interface InstallOnGlobalFetchOptions {
  autoRestore?: boolean
}

export interface FaultsController {
  /** Register a new fault rule and return a handle for inspection or removal. */
  inject: (options: FaultRuleOptions) => FaultHandle
  /** Remove a specific fault rule by id. */
  remove: (id: string) => boolean
  /** Clear all injected fault rules without uninstalling global fetch wrapper. */
  clear: () => void
  /** Return snapshots of all active fault rules and their counters. */
  list: () => readonly FaultRuleSummary[]
  /** Wrap a `fetch` implementation so matching `'fetch'` fault rules apply. */
  wrapFetch: (fetchFn?: typeof fetch) => typeof fetch
  /**
   * Install the fault-injecting wrapper onto `globalThis.fetch`.
   * Automatically registers a safe `afterEach` restore hook when running under
   * `bun:test` (disable with `{ autoRestore: false }`).
   */
  installOnGlobalFetch: (options?: InstallOnGlobalFetchOptions) => () => void
  /** Restore original `globalThis.fetch` (if installed) and clear all fault rules. */
  restore: () => void
  /**
   * Check and execute matching faults for any non-HTTP boundary (DB, cache,
   * queue, storage, custom services). Applies latency/jitter and throws when
   * triggered.
   */
  maybeFail: (target: string, context?: Record<string, unknown>) => Promise<void>
}

interface InternalFaultRule {
  id: string
  target: string
  match?: FaultMatcher
  latencyMs: number
  jitterMs: number
  errorRate: number
  status?: number
  body?: string | Record<string, unknown>
  headers?: Record<string, string>
  error?: Error | string | ((ctx: FaultContext) => Error)
  times?: number
  hits: number
  failures: number
  nextRandom: () => number
}

/** Deterministic 32-bit PRNG (Mulberry32) yielding values in `[0, 1)`. */
export function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const HTTP_STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  408: 'Request Timeout',
  409: 'Conflict',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
}

let ruleSequence = 0
const activeRules: InternalFaultRule[] = []
let savedGlobalFetch: typeof fetch | null = null
let afterEachHookRegistered = false

function extractUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  if (input instanceof Request) return input.url

  return String(input)
}

function extractMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase()
  if (input instanceof Request) return input.method.toUpperCase()

  return 'GET'
}

function ruleMatches(rule: InternalFaultRule, ctx: FaultContext): boolean {
  if (rule.target !== ctx.target) return false
  if (rule.times !== undefined && rule.hits >= rule.times) return false
  if (rule.match === undefined) return true

  if (typeof rule.match === 'function') {
    return Boolean(rule.match(ctx))
  }

  const candidate = ctx.url
    ?? (typeof ctx.metadata?.operation === 'string' ? ctx.metadata.operation : undefined)
    ?? (typeof ctx.metadata?.key === 'string' ? ctx.metadata.key : undefined)
    ?? (typeof ctx.metadata?.name === 'string' ? ctx.metadata.name : undefined)
    ?? (ctx.metadata ? JSON.stringify(ctx.metadata) : ctx.target)

  if (typeof rule.match === 'string') {
    return candidate.includes(rule.match)
  }

  return rule.match.test(candidate)
}

function resolveDelayMs(rule: InternalFaultRule): number {
  const base = Math.max(0, rule.latencyMs)
  const jitter = rule.jitterMs > 0 ? Math.floor(rule.nextRandom() * (rule.jitterMs + 1)) : 0
  return base + jitter
}

function shouldFail(rule: InternalFaultRule): boolean {
  if (rule.errorRate <= 0) return false
  if (rule.errorRate >= 1) return true

  return rule.nextRandom() < rule.errorRate
}

function buildInjectedError(rule: InternalFaultRule, ctx: FaultContext): Error {
  if (typeof rule.error === 'function') return rule.error(ctx)
  if (rule.error instanceof Error) return rule.error
  if (typeof rule.error === 'string') return new Error(rule.error)

  if (rule.status !== undefined) {
    return new Error(`Injected fault (${rule.target}) with status ${rule.status}`)
  }

  return new Error(`Injected fault for target "${rule.target}" (rule: ${rule.id})`)
}

function buildSyntheticResponse(rule: InternalFaultRule): Response {
  const status = rule.status ?? 503
  const statusText = HTTP_STATUS_TEXT[status] ?? 'Fault Injected'
  const headers = new Headers(rule.headers)
  let payload: string | null = null

  if (rule.body !== undefined) {
    if (typeof rule.body === 'string') {
      payload = rule.body
    }
    else {
      payload = JSON.stringify(rule.body)
      if (!headers.has('content-type')) headers.set('content-type', 'application/json')
    }
  }
  else {
    payload = JSON.stringify({ error: statusText, status, faultId: rule.id })
    if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  }

  return new Response(payload, { status, statusText, headers })
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()

  return new Promise(resolve => setTimeout(resolve, ms))
}

function registerSafeAfterEachRestore(): void {
  if (afterEachHookRegistered) return

  try {
    // Dynamically probe bun:test; if invoked outside a test lifecycle, safely ignore.
    // eslint-disable-next-line ts/no-require-imports
    const bunTest = require('bun:test') as { afterEach?: (fn: () => void) => void }

    if (typeof bunTest.afterEach === 'function') {
      bunTest.afterEach(() => {
        Faults.restore()
      })
      afterEachHookRegistered = true
    }
  }
  catch {
    // Not inside a Bun test runner context; caller can still invoke Faults.restore().
  }
}

/**
 * Deterministic chaos & fault injection toolkit for resilience testing.
 *
 * Supports HTTP (`fetch`) interception, custom service boundary checks
 * (`maybeFail('db', ...)`), latency + jitter, error rates, synthetic HTTP
 * error responses, finite hit budgets (`times`), and seeded PRNGs.
 */
export const Faults: FaultsController = {
  /** Register a new fault rule and return a handle for inspection or removal. */
  inject(options: FaultRuleOptions): FaultHandle {
    const id = options.id ?? `fault_${++ruleSequence}`
    const target = options.target ?? 'fetch'
    const hasFailureMode = options.status !== undefined || options.error !== undefined
    const errorRate = options.errorRate ?? (hasFailureMode ? 1 : 0)

    if (errorRate < 0 || errorRate > 1 || Number.isNaN(errorRate)) {
      throw new RangeError(`Faults.inject: errorRate must be between 0 and 1, got ${errorRate}`)
    }

    const rule: InternalFaultRule = {
      id,
      target,
      match: options.match,
      latencyMs: options.latencyMs ?? 0,
      jitterMs: options.jitterMs ?? 0,
      errorRate,
      status: options.status,
      body: options.body,
      headers: options.headers,
      error: options.error,
      times: options.times,
      hits: 0,
      failures: 0,
      nextRandom: options.seed !== undefined ? createSeededRandom(options.seed) : () => Math.random(),
    }

    // Replace existing rule with same ID if re-injected
    const existingIdx = activeRules.findIndex(r => r.id === id)

    if (existingIdx >= 0) {
      activeRules.splice(existingIdx, 1, rule)
    }
    else {
      activeRules.push(rule)
    }

    return {
      id,
      hits: () => rule.hits,
      failures: () => rule.failures,
      remove: () => {
        Faults.remove(id)
      },
    }
  },

  /** Remove a specific fault rule by id. */
  remove(id: string): boolean {
    const idx = activeRules.findIndex(r => r.id === id)
    if (idx === -1) return false

    activeRules.splice(idx, 1)
    return true
  },

  /** Clear all injected fault rules without uninstalling global fetch wrapper. */
  clear(): void {
    activeRules.length = 0
  },

  /** Return snapshots of all active fault rules and their counters. */
  list(): readonly FaultRuleSummary[] {
    return activeRules.map(rule => ({
      id: rule.id,
      target: rule.target,
      hits: rule.hits,
      failures: rule.failures,
      remaining: rule.times !== undefined ? Math.max(0, rule.times - rule.hits) : null,
    }))
  },

  /** Wrap a `fetch` implementation so matching `'fetch'` fault rules apply. */
  wrapFetch(fetchFn: typeof fetch = globalThis.fetch): typeof fetch {
    const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = extractUrl(input)
      const method = extractMethod(input, init)

      const matching = activeRules.filter(rule => ruleMatches(rule, {
        target: 'fetch',
        url,
        method,
        input,
        init,
        attempt: rule.hits + 1,
      }))

      for (const rule of matching) {
        rule.hits++
        const ctx: FaultContext = {
          target: 'fetch',
          url,
          method,
          input,
          init,
          attempt: rule.hits,
        }

        const delay = resolveDelayMs(rule)
        if (delay > 0) await sleepMs(delay)

        if (shouldFail(rule)) {
          rule.failures++

          if (rule.error !== undefined) {
            throw buildInjectedError(rule, ctx)
          }

          if (rule.status !== undefined) {
            return buildSyntheticResponse(rule)
          }

          throw buildInjectedError(rule, ctx)
        }
      }

      return fetchFn(input, init)
    }

    return Object.assign(wrapped, fetchFn) as typeof fetch
  },

  /**
   * Install the fault-injecting wrapper onto `globalThis.fetch`.
   * Automatically registers a safe `afterEach` restore hook when running under
   * `bun:test` (disable with `{ autoRestore: false }`).
   */
  installOnGlobalFetch(options: InstallOnGlobalFetchOptions = {}): () => void {
    if (!savedGlobalFetch) {
      savedGlobalFetch = globalThis.fetch
    }
    globalThis.fetch = Faults.wrapFetch(savedGlobalFetch)

    if (options.autoRestore !== false) {
      registerSafeAfterEachRestore()
    }

    return () => {
      Faults.restore()
    }
  },

  /** Restore original `globalThis.fetch` (if installed) and clear all fault rules. */
  restore(): void {
    if (savedGlobalFetch) {
      globalThis.fetch = savedGlobalFetch
      savedGlobalFetch = null
    }

    activeRules.length = 0
  },

  /**
   * Check and execute matching faults for any non-HTTP boundary (DB, cache,
   * queue, storage, custom services). Applies latency/jitter and throws when
   * triggered.
   */
  async maybeFail(target: string, context?: Record<string, unknown>): Promise<void> {
    const matching = activeRules.filter(rule => ruleMatches(rule, {
      target,
      metadata: context,
      attempt: rule.hits + 1,
    }))

    for (const rule of matching) {
      rule.hits++
      const ctx: FaultContext = {
        target,
        metadata: context,
        attempt: rule.hits,
      }

      const delay = resolveDelayMs(rule)
      if (delay > 0) await sleepMs(delay)

      if (shouldFail(rule)) {
        rule.failures++
        throw buildInjectedError(rule, ctx)
      }
    }
  },
}
