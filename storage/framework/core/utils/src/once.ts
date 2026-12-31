/**
 * Laravel 11/12 `once()` memoization utility.
 *
 * Memoizes a callback's return value by function identity (`WeakMap<Function, unknown>`)
 * when called without a `target` or explicit `key`, or per `target` object (`WeakMap<object, ...>`)
 * / explicit `key`. Distinct closures capturing different lexical variables never collide
 * across calls and remain garbage-collectible.
 */

interface TargetCache {
  byKey: Map<string | symbol, unknown>
  byFn: WeakMap<Function, unknown>
  bySignature: Map<string, unknown>
}

class OnceManager {
  private enabled = true
  private objectCache: WeakMap<object, TargetCache> = new WeakMap()
  private globalFnCache: WeakMap<Function, unknown> = new WeakMap()
  private globalKeyCache: Map<string | symbol, unknown> = new Map()

  /** Enable `once()` caching (default). */
  enable(): void {
    this.enabled = true
  }

  /** Disable `once()` caching so every call invokes its callback fresh. */
  disable(): void {
    this.enabled = false
  }

  /** Whether `once()` memoization is currently enabled. */
  isEnabled(): boolean {
    return this.enabled
  }

  /** Evict all memoized `once()` values across both global and object caches. */
  flush(): void {
    this.objectCache = new WeakMap()
    this.globalFnCache = new WeakMap()
    this.globalKeyCache.clear()
  }

  private getTargetCache(target: object): TargetCache {
    let entry = this.objectCache.get(target)

    if (!entry) {
      entry = {
        byKey: new Map(),
        byFn: new WeakMap(),
        bySignature: new Map(),
      }
      this.objectCache.set(target, entry)
    }

    return entry
  }

  /**
   * Execute `callback` once for the given target/callback identity (or explicit key)
   * and memoize its result (including falsy values such as `undefined`, `null`, `false`, `0`, `''`).
   */
  value<T>(callback: () => T, target?: object, key?: string | symbol): T {
    if (!this.enabled)
      return callback()

    // Global scope (no target object): key strictly by explicit `key` or function identity
    // (WeakMap) so distinct closures never collide across callers/tenants and are GC-able.
    if (!target) {
      if (key !== undefined) {
        if (this.globalKeyCache.has(key))
          return this.globalKeyCache.get(key) as T

        const result = callback()
        this.globalKeyCache.set(key, result)
        return result
      }

      if (this.globalFnCache.has(callback))
        return this.globalFnCache.get(callback) as T

      const result = callback()
      this.globalFnCache.set(callback, result)
      return result
    }

    // Object-scoped cache (GC-able when `target` is collected).
    const cache = this.getTargetCache(target)

    if (key !== undefined) {
      if (cache.byKey.has(key))
        return cache.byKey.get(key) as T

      const result = callback()
      cache.byKey.set(key, result)
      return result
    }

    if (cache.byFn.has(callback))
      return cache.byFn.get(callback) as T

    const signature = `${callback.name}::${callback.toString()}`
    if (cache.bySignature.has(signature))
      return cache.bySignature.get(signature) as T

    const result = callback()
    cache.byFn.set(callback, result)
    cache.bySignature.set(signature, result)
    return result
  }
}

const manager = new OnceManager()

/**
 * Control plane for `once()` memoization (`Once.flush()`, `Once.enable()`, `Once.disable()`).
 */
export const Once = {
  enable(): void {
    manager.enable()
  },
  disable(): void {
    manager.disable()
  },
  isEnabled(): boolean {
    return manager.isEnabled()
  },
  flush(): void {
    manager.flush()
  },
}

/**
 * Memoize `callback` per target object (when provided) and function identity /
 * source signature (or explicit `key`). Subsequent calls return the cached
 * value without re-executing `callback` until `Once.flush()` is called or
 * `Once.disable()` is active.
 */
export function once<T>(callback: () => T, target?: object, key?: string | symbol): T {
  const result = manager.value(callback, target, key)
  return result
}
