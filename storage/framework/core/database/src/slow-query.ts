/**
 * Slow-query monitoring (`DB.whenQueryingForLongerThan`) and non-blocking
 * Pulse query telemetry bridge (`registerPulseQueryBridge`).
 *
 * Leaf module (no imports from `./utils` or `./query-logger`) so it can be
 * wired into `db`, `DB`, `Database`, `logQuery`, and `@stacksjs/pulse`
 * without introducing circular dependencies.
 */

import { AsyncLocalStorage } from 'node:async_hooks'

export interface SlowQueryEvent {
  sql: string
  durationMs: number
  cumulativeDurationMs: number
  connection: string
  bindings?: unknown[]
  thresholdMs: number
  scope: 'query' | 'cumulative'
}

export type SlowQueryCallback = (event: SlowQueryEvent) => void | Promise<void>

export interface WhenQueryingForLongerThanOptions {
  /**
   * - `'both'` (default): fires when a single query exceeds `thresholdMs` OR when
   *   the cumulative query duration in an active request budget exceeds `thresholdMs`
   *   (once per request budget per listener).
   * - `'query'`: per-query duration check only.
   * - `'cumulative'`: per-request cumulative duration check only.
   */
  mode?: 'both' | 'query' | 'cumulative'
}

export interface PulseQueryEntry {
  sql: string
  durationMs: number
  connection: string
  bindings?: unknown[]
  slow: boolean
}

export type PulseQueryRecorder = (entry: PulseQueryEntry) => void | Promise<void>

interface RegisteredSlowQueryListener {
  thresholdMs: number
  callback: SlowQueryCallback
  mode: 'both' | 'query' | 'cumulative'
}

interface QueryDurationBudget {
  totalDurationMs: number
  triggered: Set<RegisteredSlowQueryListener>
}

interface SlowQueryRegistryState {
  listeners: Set<RegisteredSlowQueryListener>
  pulseRecorder: PulseQueryRecorder | null
  onChangeCallbacks: Set<() => void>
}

const REGISTRY_KEY = Symbol.for('stacks.database.slowQueryRegistry')
const BUDGET_KEY = Symbol.for('stacks.database.queryDurationBudget')
const PULSE_BRIDGE_KEY = Symbol.for('stacks.database.pulseQueryBridge')

function getRegistry(): SlowQueryRegistryState {
  const host = globalThis as unknown as Record<symbol, SlowQueryRegistryState | undefined>
  return host[REGISTRY_KEY] ??= {
    listeners: new Set(),
    pulseRecorder: null,
    onChangeCallbacks: new Set(),
  }
}

function getBudgetStorage(): AsyncLocalStorage<QueryDurationBudget> {
  const host = globalThis as unknown as Record<symbol, AsyncLocalStorage<QueryDurationBudget> | undefined>
  return host[BUDGET_KEY] ??= new AsyncLocalStorage<QueryDurationBudget>()
}

function notifyRegistryChanged(): void {
  for (const cb of getRegistry().onChangeCallbacks) {
    try { cb() }
    catch {}
  }
}

/** Internal hook used by `./utils` to ensure query hooks stay installed when listeners exist. */
export function onSlowQueryRegistryChange(cb: () => void): () => void {
  const reg = getRegistry()
  reg.onChangeCallbacks.add(cb)
  return () => { reg.onChangeCallbacks.delete(cb) }
}

/** Whether any slow-query listener or Pulse query bridge is currently registered. */
export function hasActiveQueryObservers(): boolean {
  const reg = getRegistry()
  const globalBridge = (globalThis as Record<symbol, unknown>)[PULSE_BRIDGE_KEY]
  return reg.listeners.size > 0 || reg.pulseRecorder !== null || typeof globalBridge === 'function'
}

/**
 * Register a callback invoked when a single query or cumulative request query
 * duration exceeds `thresholdMs`.
 *
 * Returns an unsubscribe function.
 */
export function whenQueryingForLongerThan(
  thresholdMs: number,
  callback: SlowQueryCallback,
  options: WhenQueryingForLongerThanOptions = {},
): () => void {
  if (typeof thresholdMs !== 'number' || Number.isNaN(thresholdMs) || thresholdMs < 0)
    throw new RangeError('[database] whenQueryingForLongerThan thresholdMs must be a non-negative number')
  if (typeof callback !== 'function')
    throw new TypeError('[database] whenQueryingForLongerThan requires a callback function')

  const listener: RegisteredSlowQueryListener = {
    thresholdMs,
    callback,
    mode: options.mode ?? 'both',
  }
  const reg = getRegistry()
  reg.listeners.add(listener)
  notifyRegistryChanged()

  return () => {
    reg.listeners.delete(listener)
    notifyRegistryChanged()
  }
}

/** Remove all registered `whenQueryingForLongerThan` callbacks. */
export function clearSlowQueryListeners(): void {
  const reg = getRegistry()
  reg.listeners.clear()
  notifyRegistryChanged()
}

/**
 * Establish a per-request cumulative query duration budget using `AsyncLocalStorage`.
 * Any queries executed inside `fn` accumulate toward `cumulativeDurationMs` for
 * `whenQueryingForLongerThan` listeners.
 */
export async function runWithQueryDurationBudget<T>(fn: () => T | Promise<T>): Promise<T> {
  const budget: QueryDurationBudget = {
    totalDurationMs: 0,
    triggered: new Set(),
  }
  return await getBudgetStorage().run(budget, () => fn())
}

/** Read the cumulative query duration (ms) in the current budget scope, if active. */
export function getCurrentQueryDurationMs(): number {
  return getBudgetStorage().getStore()?.totalDurationMs ?? 0
}

/**
 * Register a non-blocking Pulse query telemetry recorder (e.g. `Pulse.recordQuery`).
 * Passing `null` clears the bridge. Returns an unregister function.
 */
export function registerPulseQueryBridge(recorder: PulseQueryRecorder | null): () => void {
  const reg = getRegistry()
  reg.pulseRecorder = recorder
  const host = globalThis as unknown as Record<symbol, unknown>
  if (recorder) host[PULSE_BRIDGE_KEY] = recorder
  else delete host[PULSE_BRIDGE_KEY]
  notifyRegistryChanged()

  return () => {
    if (reg.pulseRecorder === recorder) {
      reg.pulseRecorder = null
      delete host[PULSE_BRIDGE_KEY]
      notifyRegistryChanged()
    }
  }
}

function invokeNonBlocking(fn: () => unknown): void {
  try {
    const out = fn()

    if (out && typeof (out as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(out).catch(() => {})
    }
  }
  catch {
    // Observability callbacks must never break application queries.
  }
}

/**
 * Notify registered slow-query listeners and the Pulse query bridge for an
 * executed query. Always non-blocking and error-isolated.
 */
export function recordQueryExecution(input: {
  sql: string
  durationMs: number
  connection?: string
  bindings?: unknown[]
  slowThresholdMs?: number
}): void {

  const sql = typeof input.sql === 'string' ? input.sql : ''
  if (!sql) return

  const durationMs = typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
    ? Math.max(0, input.durationMs)
    : 0
  const connection = input.connection || 'default'
  const bindings = Array.isArray(input.bindings) ? input.bindings : undefined

  const budget = getBudgetStorage().getStore()

  if (budget) {
    budget.totalDurationMs += durationMs
  }

  const cumulativeDurationMs = budget ? budget.totalDurationMs : durationMs

  const reg = getRegistry()
  let exceededAnyThreshold = durationMs > (input.slowThresholdMs ?? 100)

  for (const listener of reg.listeners) {
    const perQueryTriggered = (listener.mode === 'query' || listener.mode === 'both') && durationMs > listener.thresholdMs
    const cumulativeTriggered = (listener.mode === 'cumulative' || listener.mode === 'both')
      && budget !== undefined
      && cumulativeDurationMs > listener.thresholdMs
      && !budget.triggered.has(listener)

    if (perQueryTriggered) {
      exceededAnyThreshold = true

      if (budget && cumulativeTriggered) {
        budget.triggered.add(listener)
      }

      invokeNonBlocking(() => listener.callback({
        sql,
        durationMs,
        cumulativeDurationMs,
        connection,
        bindings,
        thresholdMs: listener.thresholdMs,
        scope: 'query',
      }))
    }
    else if (cumulativeTriggered) {
      exceededAnyThreshold = true
      budget!.triggered.add(listener)
      invokeNonBlocking(() => listener.callback({
        sql,
        durationMs,
        cumulativeDurationMs,
        connection,
        bindings,
        thresholdMs: listener.thresholdMs,
        scope: 'cumulative',
      }))
    }
  }

  const host = globalThis as unknown as Record<symbol, unknown>
  const pulseRecorder = reg.pulseRecorder ?? (typeof host[PULSE_BRIDGE_KEY] === 'function' ? host[PULSE_BRIDGE_KEY] as PulseQueryRecorder : null)

  if (pulseRecorder) {
    invokeNonBlocking(() => pulseRecorder({
      sql,
      durationMs,
      connection,
      bindings,
      slow: exceededAnyThreshold,
    }))
  }
}
