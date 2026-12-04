/**
 * Laravel 11/12 `once()` memoization utility.
 *
 * Memoizes a callback's return value per target object (WeakMap) and function
 * identity / source signature (or explicit key). Designed to work reliably in
 * Bun/JavaScriptCore even when callers invoke `once()` in tail position (where
 * ES6 Proper Tail Calls elide the enclosing method's stack frame).
 */

const GLOBAL_TARGET: unique symbol = Symbol('stacks.once.global')

type OnceCacheKey = Function | string | symbol
type OnceCacheMap = Map<OnceCacheKey, unknown>

class OnceManager {
  private enabled = true
  private objectCache: WeakMap<object, OnceCacheMap> = new WeakMap()
  private globalCache: OnceCacheMap = new Map()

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
    this.globalCache.clear()
  }

  private getMapForTarget(target?: object | typeof GLOBAL_TARGET): OnceCacheMap {
    if (!target || target === GLOBAL_TARGET)
      return this.globalCache

    let map = this.objectCache.get(target)
    if (!map) {
      map = new Map()
      this.objectCache.set(target, map)
    }
    return map
  }

  /**
   * Execute `callback` once for the given target/callback signature and memoize
   * its result (including falsy values such as `undefined`, `null`, `false`, `0`, `''`).
   */
  value<T>(callback: () => T, target?: object, key?: string | symbol): T {
    if (!this.enabled)
      return callback()

    const map = this.getMapForTarget(target ?? GLOBAL_TARGET)

    if (key !== undefined) {
      if (map.has(key))
        return map.get(key) as T
      const result = callback()
      map.set(key, result)
      return result
    }

    if (map.has(callback))
      return map.get(callback) as T

    const signature = `${callback.name}::${callback.toString()}`
    if (map.has(signature))
      return map.get(signature) as T

    const result = callback()
    map.set(callback, result)
    map.set(signature, result)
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
