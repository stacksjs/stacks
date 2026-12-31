/**
 * Anchor an in-process singleton on `globalThis[Symbol.for(key)]` so
 * independently bundled native Actions and router/middleware bundles share
 * one state instance inside the same process.
 */
export function processSingleton<T>(key: string, create: () => T): T {
  if (typeof key !== 'string' || key.length === 0)
    throw new TypeError('processSingleton requires a non-empty string key')

  const symbol = Symbol.for(key)
  const globalStore = globalThis as Record<symbol, unknown>

  if (!Object.prototype.hasOwnProperty.call(globalStore, symbol)) {
    const value = create()
    Object.defineProperty(globalStore, symbol, {
      value,
      writable: false,
      configurable: false,
      enumerable: false,
    })
  }

  return globalStore[symbol] as T
}
