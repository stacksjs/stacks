/**
 * Per-request memoized cache wrapper (`cache.memo()`).
 *
 * Wraps any `CacheDriver` with an in-memory `Map` so repeated reads (`get`,
 * `mget`, `has`, `missing`, `remember`, `getOrSet`, `rememberForever`, `sear`)
 * within a request hit memory once instead of making redundant round-trips to
 * Redis, SQLite, or SingleStore. Write and invalidation calls (`set`, `put`,
 * `mset`, `setForever`, `add`, `del`, `forget`, `remove`, `deleteMany`,
 * `clear`, `flush`, `take`, `increment`, `decrement`) automatically update or
 * invalidate the memo layer.
 *
 * When invoked inside `runWithCacheMemoScope(fn)`, all `cache.memo()` calls
 * against the same underlying store share the same request-scoped `Map` via
 * `AsyncLocalStorage`, automatically isolating concurrent requests.
 */

import type { CacheDriver, CacheStats } from '@stacksjs/types'
import { AsyncLocalStorage } from 'node:async_hooks'
import { CacheAtomicLock } from './lock'

interface MemoEntry {
  found: boolean
  hasValue: boolean
  value: unknown
  expiresAt: number | null
}

function computeMemoExpiresAt(ttl?: number): number | null {
  if (ttl === undefined || ttl === 0 || !Number.isFinite(ttl))
    return null
  return Date.now() + ttl * 1000
}

const requestMemoStorage = new AsyncLocalStorage<WeakMap<object, Map<string, MemoEntry>>>()

/**
 * Run `fn` inside a request-scoped memoization context. Every `cache.memo()`
 * call inside `fn` shares a single in-memory Map per underlying cache store,
 * discarded automatically when `fn` completes.
 */
export function runWithCacheMemoScope<T>(fn: () => T): T {
  return requestMemoStorage.run(new WeakMap<object, Map<string, MemoEntry>>(), fn)
}

function getScopedMemoMap(store: object): Map<string, MemoEntry> {
  const scope = requestMemoStorage.getStore()
  if (!scope)
    return new Map<string, MemoEntry>()

  let map = scope.get(store)
  if (!map) {
    map = new Map<string, MemoEntry>()
    scope.set(store, map)
  }
  return map
}

export type MemoizableStore = CacheDriver & {
  flexible?: <T>(key: string, ttl: [number, number], callback: () => T | Promise<T>) => Promise<T>
  sear?: <T>(key: string, callback: () => T | Promise<T>) => Promise<T>
  lock?: (name: string, seconds?: number, owner?: string) => CacheAtomicLock
  restoreLock?: (name: string, owner: string) => CacheAtomicLock
}

const DEFAULT_MAX_MEMO_ENTRIES = 10_000

export class MemoizedCache implements CacheDriver {
  private readonly store: MemoizableStore
  private readonly entries: Map<string, MemoEntry>
  private readonly maxEntries: number

  constructor(store: MemoizableStore, backingMap?: Map<string, MemoEntry>, maxEntries = DEFAULT_MAX_MEMO_ENTRIES) {
    this.store = store
    this.entries = backingMap ?? getScopedMemoMap(store)
    this.maxEntries = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : DEFAULT_MAX_MEMO_ENTRIES
  }

  private writeEntry(key: string, entry: MemoEntry): void {
    if (this.entries.has(key)) {
      this.entries.delete(key)
    }
    else if (this.entries.size >= this.maxEntries) {
      const now = Date.now()
      for (const [k, existing] of this.entries) {
        if (existing.expiresAt !== null && now >= existing.expiresAt)
          this.entries.delete(k)
      }
      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next()
        if (oldest.done)
          break
        this.entries.delete(oldest.value)
      }
    }
    this.entries.set(key, entry)
  }

  private async resolveUnderlyingExpiresAt(key: string): Promise<number | null> {
    if (typeof this.store.getTtl !== 'function')
      return null
    try {
      const raw = await this.store.getTtl(key)
      if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0)
        return raw
    }
    catch {
      // Best-effort TTL mirroring
    }
    return null
  }

  /**
   * Clear only the in-memory memo layer without flushing the underlying store.
   */
  clearMemo(): void {
    this.entries.clear()
  }

  /**
   * Number of keys currently memoized in memory.
   */
  get memoSize(): number {
    return this.entries.size
  }

  private readEntry(key: string): MemoEntry | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      this.entries.delete(key)
      return undefined
    }
    return entry
  }

  async get<T>(key: string): Promise<T | undefined> {
    const cached = this.readEntry(key)
    if (cached !== undefined && (!cached.found || cached.hasValue))
      return cached.found ? (cached.value as T) : undefined

    const value = await this.store.get<T>(key)
    const expiresAt = value !== undefined ? await this.resolveUnderlyingExpiresAt(key) : null
    this.writeEntry(key, {
      found: value !== undefined,
      hasValue: true,
      value,
      expiresAt,
    })
    return value
  }

  async mget<T>(keys: string[]): Promise<Record<string, T>> {
    const result: Record<string, T> = {}
    const missingKeys: string[] = []

    for (const key of keys) {
      const cached = this.readEntry(key)
      if (cached !== undefined && (!cached.found || cached.hasValue)) {
        if (cached.found)
          Object.defineProperty(result, key, { value: cached.value as T, enumerable: true, writable: true, configurable: true })
      }
      else {
        missingKeys.push(key)
      }
    }

    if (missingKeys.length > 0) {
      const fetched = await this.store.mget<T>(missingKeys)
      for (const key of missingKeys) {
        if (Object.prototype.hasOwnProperty.call(fetched, key) && fetched[key] !== undefined) {
          Object.defineProperty(result, key, { value: fetched[key], enumerable: true, writable: true, configurable: true })
          const expiresAt = await this.resolveUnderlyingExpiresAt(key)
          this.writeEntry(key, { found: true, hasValue: true, value: fetched[key], expiresAt })
        }
        else {
          this.writeEntry(key, { found: false, hasValue: true, value: undefined, expiresAt: null })
        }
      }
    }

    return result
  }

  async set<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    const ok = await this.store.set(key, value, ttl)
    if (!ok) {
      this.entries.delete(key)
      return false
    }
    if (value === undefined || (ttl !== undefined && ttl < 0)) {
      this.entries.delete(key)
      return true
    }
    this.writeEntry(key, { found: true, hasValue: true, value, expiresAt: computeMemoExpiresAt(ttl) })
    return true
  }

  async put<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    return await this.set(key, value, ttl)
  }

  async mset<T>(entries: Array<{ key: string, value: T, ttl?: number }>): Promise<boolean> {
    const ok = await this.store.mset(entries)
    if (!ok) {
      for (const entry of entries)
        this.entries.delete(entry.key)
      return false
    }
    for (const entry of entries) {
      if (entry.value === undefined || (entry.ttl !== undefined && entry.ttl < 0)) {
        this.entries.delete(entry.key)
      }
      else {
        this.writeEntry(entry.key, { found: true, hasValue: true, value: entry.value, expiresAt: computeMemoExpiresAt(entry.ttl) })
      }
    }
    return true
  }

  async setForever<T>(key: string, value: T): Promise<boolean> {
    const ok = await this.store.setForever(key, value)
    if (!ok || value === undefined) {
      this.entries.delete(key)
      return ok
    }
    this.writeEntry(key, { found: true, hasValue: true, value, expiresAt: null })
    return ok
  }

  async getOrSet<T>(key: string, fetcher: () => T | Promise<T>, ttl?: number): Promise<T> {
    const cached = this.readEntry(key)
    if (cached !== undefined && cached.found && cached.hasValue)
      return cached.value as T

    const value = await this.store.getOrSet(key, fetcher, ttl)
    if (value === undefined)
      this.entries.delete(key)
    else
      this.writeEntry(key, { found: true, hasValue: true, value, expiresAt: computeMemoExpiresAt(ttl) })
    return value
  }

  async remember<T>(key: string, ttl: number, callback: () => T | Promise<T>): Promise<T> {
    const cached = this.readEntry(key)
    if (cached !== undefined && cached.found && cached.hasValue)
      return cached.value as T

    const value = await this.store.remember(key, ttl, callback)
    if (value === undefined)
      this.entries.delete(key)
    else
      this.writeEntry(key, { found: true, hasValue: true, value, expiresAt: computeMemoExpiresAt(ttl) })
    return value
  }

  async rememberForever<T>(key: string, callback: () => T | Promise<T>): Promise<T> {
    const cached = this.readEntry(key)
    if (cached !== undefined && cached.found && cached.hasValue)
      return cached.value as T

    const value = await this.store.rememberForever(key, callback)
    if (value === undefined)
      this.entries.delete(key)
    else
      this.writeEntry(key, { found: true, hasValue: true, value, expiresAt: null })
    return value
  }

  async sear<T>(key: string, callback: () => T | Promise<T>): Promise<T> {
    return await this.rememberForever(key, callback)
  }

  async flexible<T>(key: string, ttl: [number, number], callback: () => T | Promise<T>): Promise<T> {
    const cached = this.readEntry(key)
    if (cached !== undefined && cached.found && cached.hasValue)
      return cached.value as T

    const value = typeof this.store.flexible === 'function'
      ? await this.store.flexible(key, ttl, callback)
      : await this.store.remember(key, ttl[0], callback)
    if (value === undefined)
      this.entries.delete(key)
    else
      this.writeEntry(key, { found: true, hasValue: true, value, expiresAt: computeMemoExpiresAt(ttl[0]) })
    return value
  }

  async del(keys: string | string[]): Promise<number> {
    const count = await this.store.del(keys)
    for (const key of Array.isArray(keys) ? keys : [keys])
      this.entries.delete(key)
    return count
  }

  async delete(keys: string | string[]): Promise<number> {
    return await this.del(keys)
  }

  async forget(key: string): Promise<boolean> {
    const count = await this.del(key)
    return count > 0
  }

  async has(key: string): Promise<boolean> {
    const cached = this.readEntry(key)
    if (cached !== undefined)
      return cached.found

    const exists = await this.store.has(key)
    const expiresAt = exists ? await this.resolveUnderlyingExpiresAt(key) : null
    this.writeEntry(key, {
      found: exists,
      hasValue: !exists,
      value: undefined,
      expiresAt,
    })
    return exists
  }

  async missing(key: string): Promise<boolean> {
    return !(await this.has(key))
  }

  async remove(key: string): Promise<void> {
    await this.store.remove(key)
    this.entries.delete(key)
  }

  async deleteMany(keys: string[]): Promise<number> {
    const count = await this.store.deleteMany(keys)
    for (const key of keys)
      this.entries.delete(key)
    return count
  }

  async clear(): Promise<void> {
    await this.store.clear()
    this.entries.clear()
  }

  async flush(): Promise<void> {
    await this.store.flush()
    this.entries.clear()
  }

  async keys(pattern?: string): Promise<string[]> {
    return await this.store.keys(pattern)
  }

  async getTtl(key: string): Promise<number | undefined> {
    return await this.store.getTtl(key)
  }

  async ttl(key: string, ttl: number): Promise<boolean> {
    const ok = await this.store.ttl(key, ttl)
    if (!ok || ttl < 0) {
      this.entries.delete(key)
    }
    else {
      const existing = this.entries.get(key)
      if (existing)
        existing.expiresAt = computeMemoExpiresAt(ttl)
    }
    return ok
  }

  async take<T>(key: string): Promise<T | undefined> {
    const value = await this.store.take<T>(key)
    this.entries.delete(key)
    return value
  }

  async add<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    const stored = await this.store.add<T>(key, value, ttl)
    if (stored) {
      if (value === undefined)
        this.entries.delete(key)
      else
        this.entries.set(key, { found: true, hasValue: true, value, expiresAt: computeMemoExpiresAt(ttl) })
    }
    else {
      // Underlying store already had a value; invalidate a stale negative memo entry
      const cached = this.readEntry(key)
      if (cached && !cached.found)
        this.entries.delete(key)
    }
    return stored
  }

  async increment(key: string, amount = 1): Promise<number> {
    const next = await this.store.increment(key, amount)
    const existing = this.readEntry(key)
    this.entries.set(key, { found: true, hasValue: true, value: next, expiresAt: existing?.expiresAt ?? null })
    return next
  }

  async decrement(key: string, amount = 1): Promise<number> {
    const next = await this.store.decrement(key, amount)
    const existing = this.readEntry(key)
    this.entries.set(key, { found: true, hasValue: true, value: next, expiresAt: existing?.expiresAt ?? null })
    return next
  }

  async getStats(): Promise<CacheStats> {
    return await this.store.getStats()
  }

  async stats(): Promise<CacheStats> {
    return await this.store.stats()
  }

  async close(): Promise<void> {
    this.entries.clear()
    await this.store.close()
  }

  async disconnect(): Promise<void> {
    this.entries.clear()
    await this.store.disconnect()
  }

  lock(name: string, seconds = 0, owner?: string): CacheAtomicLock {
    if (typeof this.store.lock === 'function')
      return this.store.lock(name, seconds, owner)
    return new CacheAtomicLock(this.store, name, seconds, owner)
  }

  restoreLock(name: string, owner: string): CacheAtomicLock {
    if (typeof this.store.restoreLock === 'function')
      return this.store.restoreLock(name, owner)
    return new CacheAtomicLock(this.store, name, 0, owner)
  }
}

export function createMemoizedCache(store: MemoizableStore): MemoizedCache {
  return new MemoizedCache(store)
}
