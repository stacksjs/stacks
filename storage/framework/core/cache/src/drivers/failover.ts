/**
 * Failover cache driver.
 *
 * Wraps an ordered list of cache stores (e.g. Redis -> SQLite -> Memory).
 * Every operation tries stores in order; if a store throws (e.g. Redis is
 * unreachable), it logs a warning and seamlessly falls over to the next store.
 */

import type { CacheDriver } from '@stacksjs/types'
import { EventEmitter } from 'node:events'
import type { CacheBackend } from './index'
import type { LockStore } from '../lock'
import { serializeExpire, serializeRelease, tryRedisLuaExpire, tryRedisLuaRelease } from '../lock'

export interface FailoverCacheOptions {
  /** Suppress `console.warn` messages on failover (useful in tests). @default false */
  silent?: boolean
  /** Optional callback invoked whenever a store fails and falls over to the next store. */
  onFailover?: (error: unknown, failedIndex: number, nextIndex: number, operation: string) => void
}

export type FailoverStoreInput = CacheBackend | CacheDriver | { readonly cacheManager: CacheBackend }

function isCacheBackend(store: unknown): store is CacheBackend {
  return (
    typeof store === 'object'
    && store !== null
    && typeof (store as CacheBackend).get === 'function'
    && typeof (store as CacheBackend).set === 'function'
    && typeof (store as CacheBackend).emit === 'function'
  )
}

function adaptStore(input: FailoverStoreInput): CacheBackend {
  if (typeof input === 'object' && input !== null && 'cacheManager' in input && isCacheBackend(input.cacheManager))
    return input.cacheManager

  if (isCacheBackend(input))
    return input

  // Wrap a plain CacheDriver (without EventEmitter.emit) into a CacheBackend
  const driver = input as CacheDriver
  const emitter = new EventEmitter()
  const backend: CacheBackend = {
    get: <T>(key: string) => driver.get<T>(key),
    mget: <T>(keys: string[]) => driver.mget<T>(keys),
    set: <T>(key: string, value: T, ttl?: number) => driver.set(key, value, ttl),
    mset: <T>(entries: Array<{ key: string, value: T, ttl?: number }>) => driver.mset(entries),
    del: (keys: string | string[]) => driver.del(keys),
    has: (key: string) => driver.has(key),
    flush: () => driver.flush(),
    keys: (pattern?: string) => driver.keys(pattern),
    getTtl: (key: string) => driver.getTtl(key),
    ttl: (key: string, ttl: number) => driver.ttl(key, ttl),
    take: <T>(key: string) => driver.take<T>(key),
    add: <T>(key: string, value: T, ttl?: number) => driver.add<T>(key, value, ttl),
    increment: (key: string, amount?: number) => driver.increment(key, amount),
    decrement: (key: string, amount?: number) => driver.decrement(key, amount),
    compareAndDelete: typeof (driver as unknown as { compareAndDelete?: CacheBackend['compareAndDelete'] }).compareAndDelete === 'function'
      ? (key: string, expectedOwner: string) => (driver as unknown as { compareAndDelete: NonNullable<CacheBackend['compareAndDelete']> }).compareAndDelete(key, expectedOwner)
      : undefined,
    compareAndExpire: typeof (driver as unknown as { compareAndExpire?: CacheBackend['compareAndExpire'] }).compareAndExpire === 'function'
      ? (key: string, expectedOwner: string, seconds: number) => (driver as unknown as { compareAndExpire: NonNullable<CacheBackend['compareAndExpire']> }).compareAndExpire(key, expectedOwner, seconds)
      : undefined,
    close: () => driver.close(),
    emit: (event: string | symbol, ...args: unknown[]) => emitter.emit(event, ...args),
    getStats: async () => {
      const s = await driver.getStats()
      return {
        hits: s.hits,
        misses: s.misses,
        keys: s.keys,
        ksize: 0,
        vsize: s.size ?? 0,
      }
    },
  }
  return Object.assign(backend, {
    cacheManager: (driver as unknown as { cacheManager?: unknown }).cacheManager ?? driver,
  })
}

export class FailoverCacheStore extends EventEmitter implements CacheBackend {
  private readonly stores: CacheBackend[]
  private readonly silent: boolean
  private readonly onFailover?: FailoverCacheOptions['onFailover']

  constructor(stores: readonly FailoverStoreInput[], options: FailoverCacheOptions = {}) {
    super()
    if (!stores || stores.length === 0)
      throw new Error('[cache] Failover cache requires at least one store')
    this.stores = stores.map(adaptStore)
    this.silent = options.silent ?? false
    this.onFailover = options.onFailover
  }

  private async runWithFailover<T>(operation: string, execute: (store: CacheBackend) => Promise<T>): Promise<T> {
    let lastError: unknown
    for (let i = 0; i < this.stores.length; i++) {
      const store = this.stores[i]
      if (!store)
        continue
      try {
        return await execute(store)
      }
      catch (error) {
        // Validation / type errors (e.g. non-integer increment, invalid TTL) are caller errors,
        // not backend store outages — rethrow immediately without failing over to secondary stores.
        if (error instanceof TypeError || error instanceof RangeError)
          throw error
        lastError = error
        const nextIndex = i + 1
        if (nextIndex < this.stores.length) {
          if (!this.silent) {
            const msg = error instanceof Error ? error.message : String(error)
            console.warn(`[cache] Failover store #${i} failed during ${operation} (${msg}); falling over to store #${nextIndex}.`)
          }
          this.onFailover?.(error, i, nextIndex, operation)
          this.emit('failover', { error, failedIndex: i, nextIndex, operation })
        }
      }
    }
    throw lastError
  }

  get<T>(key: string): Promise<T | undefined> {
    return this.runWithFailover('get', store => store.get<T>(key))
  }

  mget<T>(keys: string[]): Promise<Record<string, T>> {
    return this.runWithFailover('mget', store => store.mget<T>(keys))
  }

  set<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    return this.runWithFailover('set', store => store.set(key, value, ttl))
  }

  mset<T>(entries: Array<{ key: string, value: T, ttl?: number }>): Promise<boolean> {
    return this.runWithFailover('mset', store => store.mset(entries))
  }

  del(keys: string | string[]): Promise<number> {
    return this.runWithFailover('del', store => store.del(keys))
  }

  has(key: string): Promise<boolean> {
    return this.runWithFailover('has', store => store.has(key))
  }

  flush(): Promise<void> {
    return this.runWithFailover('flush', store => store.flush())
  }

  keys(pattern?: string): Promise<string[]> {
    return this.runWithFailover('keys', store => store.keys(pattern))
  }

  getTtl(key: string): Promise<number | undefined> {
    return this.runWithFailover('getTtl', store => store.getTtl(key))
  }

  ttl(key: string, ttl: number): Promise<boolean> {
    return this.runWithFailover('ttl', store => store.ttl(key, ttl))
  }

  take<T>(key: string): Promise<T | undefined> {
    return this.runWithFailover('take', store => store.take<T>(key))
  }

  add<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    return this.runWithFailover('add', store => store.add<T>(key, value, ttl))
  }

  increment(key: string, amount?: number): Promise<number> {
    return this.runWithFailover('increment', store => store.increment(key, amount))
  }

  decrement(key: string, amount?: number): Promise<number> {
    return this.runWithFailover('decrement', store => store.decrement(key, amount))
  }

  compareAndDelete(key: string, expectedOwner: string): Promise<boolean> {
    return this.runWithFailover('compareAndDelete', async (store) => {
      if (typeof store.compareAndDelete === 'function')
        return await store.compareAndDelete(key, expectedOwner)
      const luaResult = await tryRedisLuaRelease(store as unknown as LockStore, key, expectedOwner)
      if (luaResult !== undefined)
        return luaResult
      return await serializeRelease(key, async () => {
        const current = await store.get<string>(key)
        if (current !== expectedOwner)
          return false
        return (await store.del(key)) > 0
      })
    })
  }

  compareAndExpire(key: string, expectedOwner: string, seconds: number): Promise<boolean> {
    return this.runWithFailover('compareAndExpire', async (store) => {
      if (typeof store.compareAndExpire === 'function')
        return await store.compareAndExpire(key, expectedOwner, seconds)
      return await tryRedisLuaExpire(store as unknown as LockStore, key, expectedOwner, seconds)
        ?? await serializeExpire(store, key, expectedOwner, seconds)
    })
  }

  getStats(): Promise<{ hits: number, misses: number, keys: number, ksize: number, vsize: number }> {
    return this.runWithFailover('getStats', store => store.getStats())
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.stores.map(store => store.close()))
  }
}
