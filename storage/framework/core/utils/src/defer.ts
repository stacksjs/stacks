import { AsyncLocalStorage } from 'node:async_hooks'
import { log } from '@stacksjs/logging'

/**
 * Laravel 11/12 `defer()` post-response execution helper.
 *
 * Shares the exact same process-global `AsyncLocalStorage` symbols as
 * `@stacksjs/router`'s `defer.ts` so `defer()` imported from either
 * `@stacksjs/utils` or `@stacksjs/router` enqueues into the active HTTP request.
 */

export type DeferredFn = () => void | Promise<void>

export interface DeferredScope {
  callbacks: DeferredCallback[]
  inline: boolean
  pendingInline: Array<Promise<unknown>>
}

export const DEFER_STORAGE_KEY: symbol = Symbol.for('stacks.defer.storage')
export const DEFER_FALLBACK_KEY: symbol = Symbol.for('stacks.defer.fallback')

function getGlobalRegistry(): Record<symbol, unknown> {
  return globalThis as unknown as Record<symbol, unknown>
}

function getDeferStorage(): AsyncLocalStorage<DeferredScope> {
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

  always(value = true): this {
    this._always = value
    return this
  }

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

function insertOrReplaceByName(scope: DeferredScope, entry: DeferredCallback): void {
  const name = entry.getName()

  if (name) {
    const existingIdx = scope.callbacks.findIndex(cb => cb !== entry && cb.getName() === name)

    if (existingIdx !== -1) {
      scope.callbacks.splice(existingIdx, 1)
    }
  }

  if (!scope.callbacks.includes(entry)) {
    scope.callbacks.push(entry)
  }
}

/**
 * Queue a callback to run after the HTTP response has been sent (or immediately
 * inline when running inside `withoutDefer`).
 */
export function defer(callback: DeferredFn, name?: string, always = false): DeferredCallback {
  const scope = getActiveScope()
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

  insertOrReplaceByName(scope, entry)
  return entry
}

/**
 * Execute all queued deferred callbacks in the active scope.
 * When `hadError` is `true`, only callbacks marked `.always()` run.
 */
export async function runDeferredCallbacks(hadError = false): Promise<void> {
  const scope = getActiveScope()
  if (scope.callbacks.length === 0)
    return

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

/** Clear all queued deferred callbacks in the active scope without running them. */
export function flushDeferred(): void {
  const scope = getActiveScope()
  scope.callbacks.length = 0
  scope.pendingInline.length = 0
}

/** Inspect currently queued deferred callbacks in the active scope. */
export function getDeferredCallbacks(): readonly DeferredCallback[] {
  return [...getActiveScope().callbacks]
}

/** Run `fn` with deferred callbacks executing inline immediately (useful in tests). */
export function withoutDefer<T>(fn: () => T): T {
  const scope: DeferredScope = {
    callbacks: [],
    inline: true,
    pendingInline: [],
  }

  const result = getDeferStorage().run(scope, fn)
  if (isPromiseLike(result)) {
    return Promise.resolve(result).finally(async () => {
      // A callback can register more work after its own first await.
      while (scope.pendingInline.length > 0) {
        await Promise.allSettled(scope.pendingInline.splice(0))
      }
    }) as unknown as T
  }

  return result
}
