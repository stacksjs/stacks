import { AsyncLocalStorage } from 'node:async_hooks'
import { log } from '@stacksjs/logging/runtime'

/**
 * Laravel 11/12 `defer()` post-response execution helper.
 *
 * Callbacks queued via `defer(...)` inside an HTTP request run asynchronously
 * immediately AFTER the HTTP `Response` has been returned to the client —
 * keeping response latency low while still preserving the request's `Context`.
 */

export type DeferredFn = () => void | Promise<void>

export interface DeferredScope {
  callbacks: DeferredCallback[]
  inline: boolean
  pendingInline: Array<Promise<unknown>>
}

/**
 * Process-global symbols so `@stacksjs/router` and `@stacksjs/utils` (and any
 * duplicate module copies in the same Bun process) operate on the exact same
 * per-request AsyncLocalStorage deferred queue.
 */
export const DEFER_STORAGE_KEY: symbol = Symbol.for('stacks.defer.storage')
export const DEFER_FALLBACK_KEY: symbol = Symbol.for('stacks.defer.fallback')
export const DEFER_ACTIVE_PROMISES_KEY: symbol = Symbol.for('stacks.defer.activePromises')

function getGlobalRegistry(): Record<symbol, unknown> {
  return globalThis as unknown as Record<symbol, unknown>
}

function getActiveDeferredPromises(): Set<Promise<void>> {
  const g = getGlobalRegistry()
  let set = g[DEFER_ACTIVE_PROMISES_KEY] as Set<Promise<void>> | undefined

  if (!set) {
    set = new Set<Promise<void>>()
    g[DEFER_ACTIVE_PROMISES_KEY] = set
  }

  return set
}

/**
 * Track an in-flight post-response deferred execution promise so graceful
 * shutdown can await all pending callbacks via {@link drainDeferredCallbacks}.
 */
export function trackDeferredPromise(promise: Promise<void>): Promise<void> {
  const active = getActiveDeferredPromises()
  const settled = promise.then(
    () => { active.delete(settled) },
    () => { active.delete(settled) },
  )
  active.add(settled)
  return settled
}

/**
 * Number of currently in-flight post-response deferred callback batches.
 */
export function getPendingDeferredCount(): number {
  return getActiveDeferredPromises().size
}

/**
 * Await all in-flight post-response deferred callbacks up to `timeoutMs`.
 * Returns `true` if all callbacks settled before the deadline, `false` if
 * the timeout elapsed while callbacks were still running.
 */
export async function drainDeferredCallbacks(timeoutMs = 5000): Promise<boolean> {
  const active = getActiveDeferredPromises()
  if (active.size === 0)
    return true

  const deadline = Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : 5000)

  const waitAll = async (): Promise<boolean> => {
    while (active.size > 0) {
      await Promise.allSettled([...active])
    }

    return true
  }

  let timer: ReturnType<typeof setTimeout> | undefined

  try {
    return await Promise.race([
      waitAll(),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(active.size === 0), deadline)
      }),
    ])
  }
  finally {
    if (timer !== undefined)
      clearTimeout(timer)
  }
}

export function getDeferStorage(): AsyncLocalStorage<DeferredScope> {
  const g = getGlobalRegistry()
  let storage = g[DEFER_STORAGE_KEY] as AsyncLocalStorage<DeferredScope> | undefined

  if (!storage) {
    storage = new AsyncLocalStorage<DeferredScope>()
    g[DEFER_STORAGE_KEY] = storage
  }

  return storage
}

function getFallbackScope(): DeferredScope {
  const g = getGlobalRegistry()
  let fallback = g[DEFER_FALLBACK_KEY] as DeferredScope | undefined

  if (!fallback) {
    fallback = { callbacks: [], inline: false, pendingInline: [] }
    g[DEFER_FALLBACK_KEY] = fallback
  }

  return fallback
}

function getActiveScope(): DeferredScope {
  return getDeferStorage().getStore() ?? getFallbackScope()
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof (value as { then?: unknown }).then === 'function'
}

function reportDeferredError(callback: DeferredCallback, error: unknown): void {
  const label = callback.getName() ? `deferred callback "${callback.getName()}"` : 'deferred callback'
  const reason = error instanceof Error ? error.stack || error.message : String(error)

  try {
    void log.error(`[defer] Error executing ${label}: ${reason}`)
  }
  catch {
    console.error(`[defer] Error executing ${label}:`, error)
  }
}

/**
 * Wrapper around a single deferred callback supporting `.always()` and `.name()`.
 */
export class DeferredCallback {
  readonly callback: DeferredFn
  private _name?: string
  private _always: boolean
  private readonly onRename?: (self: DeferredCallback, newName: string) => void

  constructor(
    callback: DeferredFn,
    name?: string,
    always = false,
    onRename?: (self: DeferredCallback, newName: string) => void,
  ) {
    this.callback = callback
    this._name = name
    this._always = always
    this.onRename = onRename
  }

  /**
   * Ensure this deferred callback still runs even if the request handler threw
   * an error or returned a 5xx status code.
   */
  always(value = true): this {
    this._always = value
    return this
  }

  /**
   * Assign a name to this deferred callback. If another pending deferred
   * callback in the current scope already has the same name, it is replaced.
   */
  name(name: string): this {
    this._name = name
    this.onRename?.(this, name)
    return this
  }

  getName(): string | undefined {
    return this._name
  }

  shouldRunAlways(): boolean {
    return this._always
  }

  invoke(): void | Promise<void> {
    return this.callback()
  }
}

const MAX_FALLBACK_DEFERRED_CALLBACKS = 1_000

function insertOrReplaceByName(scope: DeferredScope, entry: DeferredCallback, isFallback = false): void {
  const name = entry.getName()

  if (name) {
    const existingIdx = scope.callbacks.findIndex(cb => cb !== entry && cb.getName() === name)

    if (existingIdx !== -1) {
      scope.callbacks.splice(existingIdx, 1)
    }
  }

  if (!scope.callbacks.includes(entry)) {
    // Bound the process-global fallback queue when `defer()` is invoked outside
    // an HTTP/ALS scope so forgotten callbacks cannot leak memory indefinitely.
    if (isFallback && scope.callbacks.length >= MAX_FALLBACK_DEFERRED_CALLBACKS) {
      scope.callbacks.splice(0, scope.callbacks.length - MAX_FALLBACK_DEFERRED_CALLBACKS + 1)
    }

    scope.callbacks.push(entry)
  }
}

/**
 * Queue a callback to run after the HTTP response has been sent.
 *
 * Inside `withoutDefer(fn)` the callback runs inline immediately.
 */
export function defer(callback: DeferredFn, name?: string, always = false): DeferredCallback {
  const alsScope = getDeferStorage().getStore()
  const isFallback = !alsScope
  const scope = alsScope ?? getFallbackScope()
  const entry = new DeferredCallback(callback, name, always, (self, newName) => {
    const idx = scope.callbacks.findIndex(cb => cb !== self && cb.getName() === newName)

    if (idx !== -1) {
      scope.callbacks.splice(idx, 1)
    }
  })

  if (scope.inline) {
    try {
      const result = entry.invoke()

      if (isPromiseLike(result)) {
        const tracked = Promise.resolve(result).catch((err) => {
          reportDeferredError(entry, err)
        })
        scope.pendingInline.push(tracked)
      }
    }
    catch (err) {
      reportDeferredError(entry, err)
    }

    return entry
  }

  insertOrReplaceByName(scope, entry, isFallback)
  return entry
}

/**
 * Execute all eligible deferred callbacks in `scope` (or the active scope) and
 * drain the queue. Errors in individual callbacks are caught and logged so one
 * failing task never blocks subsequent callbacks or crashes the server.
 */
export async function runDeferredCallbacksFromScope(
  scope: DeferredScope,
  hadError = false,
): Promise<void> {
  if (scope.callbacks.length === 0)
    return

  const run = getDeferStorage().run(scope, async () => {
    // Drain newly queued work after its siblings, under the same error policy.
    while (scope.callbacks.length > 0) {
      const batch = scope.callbacks.splice(0, scope.callbacks.length)

      for (const entry of batch) {
        if (hadError && !entry.shouldRunAlways())
          continue

        try {
          await entry.invoke()
        }
        catch (err) {
          reportDeferredError(entry, err)
        }
      }
    }
  })

  await trackDeferredPromise(run)
}

/**
 * Run all queued deferred callbacks in the active scope.
 * When `hadError` is `true`, only callbacks marked `.always()` are executed.
 */
export async function runDeferredCallbacks(hadError = false): Promise<void> {
  await runDeferredCallbacksFromScope(getActiveScope(), hadError)
}

/**
 * Discard all queued deferred callbacks in the active scope without running them.
 */
export function flushDeferred(): void {
  const scope = getActiveScope()
  scope.callbacks.length = 0
  scope.pendingInline.length = 0
}

/**
 * Inspect currently queued deferred callbacks in the active scope.
 */
export function getDeferredCallbacks(): readonly DeferredCallback[] {
  return [...getActiveScope().callbacks]
}

/**
 * Run `fn` with deferred execution disabled so any `defer()` calls inside `fn`
 * execute inline immediately (ideal for tests).
 */
export function withoutDefer<T>(fn: () => T): T {
  const scope: DeferredScope = {
    callbacks: [],
    inline: true,
    pendingInline: [],
  }

  const result = getDeferStorage().run(scope, fn)
  if (isPromiseLike(result)) {
    return Promise.resolve(result).then(async (value) => {
      if (scope.pendingInline.length > 0) {
        await Promise.allSettled(scope.pendingInline)
      }

      return value
    }) as unknown as T
  }

  return result
}

/**
 * Run `fn` inside a fresh per-request deferred scope (inheriting `inline: true`
 * if already running inside `withoutDefer`).
 */
export function runWithDeferredScope<T>(fn: (scope: DeferredScope) => T): T {
  const parent = getDeferStorage().getStore()
  const scope: DeferredScope = {
    callbacks: [],
    inline: parent?.inline === true,
    pendingInline: parent?.inline === true ? parent.pendingInline : [],
  }
  return getDeferStorage().run(scope, () => fn(scope))
}
