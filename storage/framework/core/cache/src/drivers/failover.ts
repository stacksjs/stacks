/**
 * Failover cache driver.
 *
 * Wraps an ordered list of cache stores (e.g. Redis -> SQLite -> Memory).
 * Every operation tries stores in order; if a store throws (e.g. Redis is
 * unreachable), it logs a warning and seamlessly falls over to the next store.
 *
 * A store that was down missed what was deleted or replaced meanwhile. Those
 * keys are remembered and removed from it before it is used again, so an
 * invalidation made during an outage still holds afterwards. Each process
 * remembers its own writes; it cannot know about another's.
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

/** How often a store that stays down is reported. */
const FAILOVER_WARNING_INTERVAL_MS = 60_000
/** Most keys remembered per store. The oldest go first; they still expire with their TTL. */
const MAX_TRACKED_KEYS = 100_000
const RECONCILE_CHUNK = 500

/** What a write replaces or removes: some keys, or everything. */
type Changed = readonly string[] | 'all'

/** What one store has missed, and what it was given while standing in. */
interface StoreState {
  missed: Set<string>
  missedAll: boolean
  /** Keys written here while an earlier store was down. Wrong once that store changes them. */
  standIn: Set<string>
  reconciling?: Promise<void>
  warnedAt: number
}

function track(keys: Set<string>, key: string): void {
  if (keys.size >= MAX_TRACKED_KEYS && !keys.has(key))
    keys.delete(keys.values().next().value!)
  keys.add(key)
}

export class FailoverCacheStore extends EventEmitter implements CacheBackend {
  private readonly stores: CacheBackend[]
  private readonly states: StoreState[]
  private readonly silent: boolean
  private readonly onFailover?: FailoverCacheOptions['onFailover']

  constructor(stores: readonly FailoverStoreInput[], options: FailoverCacheOptions = {}) {
    super()
    if (!stores || stores.length === 0)
      throw new Error('[cache] Failover cache requires at least one store')
    this.stores = stores.map(adaptStore)
    this.states = this.stores.map(() => ({ missed: new Set(), missedAll: false, standIn: new Set(), warnedAt: Number.NEGATIVE_INFINITY }))
    this.silent = options.silent ?? false
    this.onFailover = options.onFailover
  }

  /** Remove from a store what changed while it was not the one answering. */
  private async reconcile(index: number): Promise<void> {
    const state = this.states[index]!
    const store = this.stores[index]!
    while (state.reconciling || state.missedAll || state.missed.size > 0) {
      state.reconciling ??= (async () => {
        const { missed, missedAll } = state
        state.missed = new Set()
        state.missedAll = false
        try {
          if (missedAll) {
            await store.flush()
          }
          else {
            const keys = [...missed]
            for (let i = 0; i < keys.length; i += RECONCILE_CHUNK)
              await store.del(keys.slice(i, i + RECONCILE_CHUNK))
          }
        }
        catch (error) {
          state.missedAll ||= missedAll
          for (const key of missed) track(state.missed, key)
          throw error
        }
      })().finally(() => { state.reconciling = undefined })
      await state.reconciling
    }
  }

  /** Note which other stores now hold an outdated copy of what store `index` changed. */
  private recordChange(index: number, changed: Changed): void {
    for (const [other, state] of this.states.entries()) {
      if (other === index) continue
      const failed = other < index
      if (changed === 'all') {
        if (!failed && state.standIn.size === 0) continue
        state.missedAll = true
        state.standIn.clear()
        continue
      }
      for (const key of changed) {
        if (failed) track(state.missed, key)
        else if (state.standIn.delete(key)) track(state.missed, key)
      }
    }
  }

  private recordStandIn(index: number, written: readonly string[]): void {
    if (index === 0) return
    for (const key of written) track(this.states[index]!.standIn, key)
  }

  /**
   * `changed` is what the operation replaces or removes, and `written` the keys
   * it may leave a value under. A counter or an `add` is only `written`: a
   * store that was down keeps its own, which is closer than none.
   */
  private async runWithFailover<T>(
    operation: string,
    execute: (store: CacheBackend) => Promise<T>,
    effect: { changed?: Changed, written?: readonly string[] } = {},
  ): Promise<T> {
    let lastError: unknown
    for (let i = 0; i < this.stores.length; i++) {
      const store = this.stores[i]
      if (!store)
        continue
      try {
        await this.reconcile(i)
        const result = await execute(store)
        if (effect.changed) this.recordChange(i, effect.changed)
        if (effect.written) this.recordStandIn(i, effect.written)
        return result
      }
      catch (error) {
        // Validation / type errors (e.g. non-integer increment, invalid TTL) are caller errors,
        // not backend store outages — rethrow immediately without failing over to secondary stores.
        if (error instanceof TypeError || error instanceof RangeError)
          throw error
        lastError = error
        const nextIndex = i + 1
        if (nextIndex < this.stores.length) {
          const state = this.states[i]!
          const now = performance.now()
          // Every operation falls over while a store is down. One line a minute
          // says so; a line per operation buries the rest of the log.
          if (!this.silent && now - state.warnedAt >= FAILOVER_WARNING_INTERVAL_MS) {
            state.warnedAt = now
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

  mget<T = unknown, const K extends string = string>(keys: readonly K[]): Promise<Partial<Record<K, T>>> {
    return this.runWithFailover('mget', store => store.mget<T>([...keys])) as Promise<Partial<Record<K, T>>>
  }

  set<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    return this.runWithFailover('set', store => store.set(key, value, ttl), { changed: [key], written: [key] })
  }

  mset<T>(entries: ReadonlyArray<{ key: string, value: T, ttl?: number }>): Promise<boolean> {
    const keys = entries.map(entry => entry.key)
    return this.runWithFailover('mset', store => store.mset([...entries]), { changed: keys, written: keys })
  }

  del(keys: string | readonly string[]): Promise<number> {
    const normalized = typeof keys === 'string' ? keys : [...keys]
    return this.runWithFailover('del', store => store.del(normalized), { changed: typeof keys === 'string' ? [keys] : keys })
  }

  has(key: string): Promise<boolean> {
    return this.runWithFailover('has', store => store.has(key))
  }

  flush(): Promise<void> {
    return this.runWithFailover('flush', store => store.flush(), { changed: 'all' })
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
    return this.runWithFailover('take', store => store.take<T>(key), { changed: [key] })
  }

  add<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    return this.runWithFailover('add', store => store.add<T>(key, value, ttl), { written: [key] })
  }

  increment(key: string, amount?: number): Promise<number> {
    return this.runWithFailover('increment', store => store.increment(key, amount), { written: [key] })
  }

  decrement(key: string, amount?: number): Promise<number> {
    return this.runWithFailover('decrement', store => store.decrement(key, amount), { written: [key] })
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
