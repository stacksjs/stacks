/**
 * LRU cache driver.
 *
 * A bounded in-process cache: once it holds `maxKeys` entries (or `maxBytes`
 * of estimated value size), a write evicts the least recently used entry
 * instead of failing. Reads and writes both count as use. A full cache is
 * never an error, which is what a hot-path cache in front of a request needs:
 * the worst a burst of new keys can do is push older ones out.
 *
 * When to use which driver:
 * - `lru`: per-process hot data that is cheap to recompute (suggestion
 *   results, parsed documents). Bounded; entries die with the process.
 * - `memory`: small per-process data with no natural bound worry. With
 *   `maxKeys` set it evicts the same way, since a bounded memory cache now
 *   uses this store.
 * - `redis` / `sqlite` / `singlestore`: entries shared between processes or
 *   kept across restarts.
 *
 * Like the SQLite and SingleStore stores, it implements the `CacheBackend`
 * surface `StacksCache` consumes, so it inherits stampede protection and tags.
 */

import { EventEmitter } from 'node:events'

export interface LruCacheOptions {
  /** Maximum number of entries; the least recently used is evicted beyond it. @default 1000 */
  maxKeys?: number
  /**
   * Maximum total estimated size of the values, in bytes (0 = no byte limit).
   * Bounds memory when a few values are large. Measured with `sizeOf`.
   */
  maxBytes?: number
  /** Estimate a value's size in bytes for `maxBytes`. Defaults to its JSON length in UTF-16 bytes. */
  sizeOf?: (value: unknown) => number
  /** Default TTL in seconds (0 = no expiration). @default 0 */
  stdTTL?: number
  /** Clone values on the way in and out, so callers cannot mutate a cached value in place. @default true */
  useClones?: boolean
  /** Key prefix for namespacing. */
  prefix?: string
}

/** What `getStats()` reports. `evictions` counts entries pushed out by `maxKeys` or `maxBytes`. */
export interface LruCacheStats {
  hits: number
  misses: number
  keys: number
  ksize: number
  vsize: number
  evictions: number
}

interface Entry {
  tags?: Set<string>
  value: unknown
  /** Epoch ms; 0 = never expires. */
  expiresAt: number
  size: number
}

function expiryForSeconds(seconds: number): number {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0)
    throw new RangeError('Cache TTL must be a finite non-negative number of seconds')
  if (seconds === 0) return 0
  const expiry = Date.now() + seconds * 1000
  if (!Number.isFinite(expiry) || expiry > Number.MAX_SAFE_INTEGER)
    throw new RangeError('Cache TTL exceeds the supported expiry range')
  return expiry
}

/** The default size estimate: a value's JSON length, two bytes per UTF-16 unit. */
export function estimateSize(value: unknown): number {
  if (value === undefined || value === null)
    return 0
  if (typeof value === 'string')
    return value.length * 2
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value))
    return value.byteLength
  try {
    return (JSON.stringify(value)?.length ?? 0) * 2
  }
  catch {
    return 0
  }
}

/** Linear-time `*` glob matcher; nothing else is a wildcard (ReDoS-free). */
function globMatch(pattern: string, value: string): boolean {
  let p = 0
  let v = 0
  let starIdx = -1
  let matchIdx = 0
  const pLen = pattern.length
  const vLen = value.length

  while (v < vLen) {
    if (p < pLen && pattern[p] === '*') {
      while (p < pLen && pattern[p] === '*') p++
      if (p === pLen) return true
      starIdx = p - 1
      matchIdx = v
    }
    else if (p < pLen && pattern[p] === value[v]) {
      p++
      v++
    }
    else if (starIdx !== -1) {
      p = starIdx + 1
      matchIdx++
      v = matchIdx
    }
    else {
      return false
    }
  }

  while (p < pLen && pattern[p] === '*') p++
  return p === pLen
}

export class LruCacheStore extends EventEmitter {
  /** Map iteration order is insertion order: the first entry is the least recently used. */
  private readonly entries = new Map<string, Entry>()
  private readonly maxKeys: number
  private readonly maxBytes: number
  private readonly sizeOf: (value: unknown) => number
  private readonly stdTTL: number
  private readonly useClones: boolean
  private readonly prefix: string
  private bytes = 0
  private timedEntries = 0
  private minExpiresAt = Number.POSITIVE_INFINITY
  private hits = 0
  private misses = 0
  private evictions = 0

  constructor(options: LruCacheOptions = {}) {
    super()
    this.maxKeys = options.maxKeys ?? 1000
    if (!Number.isInteger(this.maxKeys) || this.maxKeys < 1)
      throw new RangeError('[cache] The LRU driver needs a positive integer maxKeys')
    this.maxBytes = options.maxBytes ?? 0
    if (!Number.isFinite(this.maxBytes) || this.maxBytes < 0)
      throw new RangeError('[cache] maxBytes must be a non-negative number')
    this.sizeOf = options.sizeOf ?? estimateSize
    this.stdTTL = options.stdTTL ?? 0
    expiryForSeconds(this.stdTTL)
    this.useClones = options.useClones ?? true
    this.prefix = options.prefix ?? ''
  }

  private k(key: string): string {
    return this.prefix ? `${this.prefix}:${key}` : key
  }

  private clone<T>(value: T): T {
    return this.useClones && value !== null && typeof value === 'object' ? structuredClone(value) : value
  }

  // The earliest deadline is a lower bound. Removing or extending it can
  // cause one early sweep, which calculates the exact minimum again.
  private trackExpiry(previous: number, next: number): void {
    if (previous !== 0) {
      this.timedEntries--
      if (this.timedEntries === 0)
        this.minExpiresAt = Number.POSITIVE_INFINITY
    }
    if (next !== 0) {
      this.timedEntries++
      this.minExpiresAt = Math.min(this.minExpiresAt, next)
    }
  }

  private remove(fullKey: string, entry: Entry): void {
    this.entries.delete(fullKey)
    this.bytes -= entry.size
    this.trackExpiry(entry.expiresAt, 0)
  }

  private resetEntries(): void {
    this.entries.clear()
    this.bytes = 0
    this.timedEntries = 0
    this.minExpiresAt = Number.POSITIVE_INFINITY
  }

  /** The live entry for a key, dropping it if it has expired. */
  private live(fullKey: string): Entry | undefined {
    const entry = this.entries.get(fullKey)
    if (!entry)
      return undefined
    if (entry.expiresAt !== 0 && entry.expiresAt <= Date.now()) {
      this.remove(fullKey, entry)
      this.emit('expired', fullKey, entry.value)
      return undefined
    }
    return entry
  }

  /** Mark an entry most recently used. */
  private touch(fullKey: string, entry: Entry): void {
    this.entries.delete(fullKey)
    this.entries.set(fullKey, entry)
  }

  private measure(value: unknown): number {
    return this.maxBytes > 0 ? Math.max(0, this.sizeOf(value) || 0) : 0
  }

  private evict(fullKey: string, entry: Entry): void {
    this.remove(fullKey, entry)
    this.evictions++
    this.emit('evict', fullKey, entry.value)
  }

  private evictUntilWithinLimits(): void {
    const overBytes = () => this.maxBytes > 0 && this.bytes > this.maxBytes
    if (this.entries.size <= this.maxKeys && !overBytes())
      return
    // Only sweep for expired entries when at least one TTL has actually elapsed;
    // otherwise skip the O(N) scan and evict directly from the LRU front in O(1).
    const now = Date.now()
    if (this.timedEntries > 0 && now >= this.minExpiresAt) {
      let nextMin = Number.POSITIVE_INFINITY
      for (const [key, entry] of this.entries) {
        if (entry.expiresAt !== 0) {
          if (entry.expiresAt <= now) {
            this.remove(key, entry)
          }
          else if (entry.expiresAt < nextMin) {
            nextMin = entry.expiresAt
          }
        }
      }
      this.minExpiresAt = nextMin
    }
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.maxKeys && !overBytes())
        break
      this.evict(key, entry)
    }
  }

  private write(key: string, value: unknown, ttl?: number): boolean {
    const expiresAt = expiryForSeconds(ttl === undefined ? this.stdTTL : ttl)
    const fullKey = this.k(key)
    if (value === undefined) {
      const existing = this.entries.get(fullKey)
      if (existing) {
        this.remove(fullKey, existing)
        this.emit('del', key, existing.value)
      }
      return true
    }
    const size = this.measure(value)
    // A value larger than the whole budget cannot be kept without evicting
    // everything else for nothing; it is simply not cached.
    if (this.maxBytes > 0 && size > this.maxBytes)
      return false
    const candidate = { value: this.clone(value), expiresAt, size }
    const existing = this.entries.get(fullKey)
    if (existing)
      this.remove(fullKey, existing)
    this.entries.set(fullKey, candidate)
    this.bytes += size
    this.trackExpiry(0, expiresAt)
    this.evictUntilWithinLimits()
    this.emit('set', key, value)
    return true
  }

  // Keep membership on the entry so eviction, expiry and replacement
  // discard the tags at the same time, without consuming an LRU slot.
  addTags(key: string, tags: readonly string[]): void {
    const entry = this.live(this.k(key))
    if (!entry) return
    entry.tags ??= new Set()
    for (const tag of tags)
      entry.tags.add(tag)
  }

  taggedKeys(tag: string): string[] {
    const keys: string[] = []
    const offset = this.prefix ? this.prefix.length + 1 : 0
    for (const [fullKey, entry] of this.entries) {
      if (entry.tags?.has(tag) && this.live(fullKey))
        keys.push(fullKey.slice(offset))
    }
    return keys
  }

  async get<T>(key: string): Promise<T | undefined> {
    const fullKey = this.k(key)
    const entry = this.live(fullKey)
    if (!entry) {
      this.misses++
      return undefined
    }
    this.hits++
    this.touch(fullKey, entry)
    return this.clone(entry.value as T)
  }

  async mget<T = unknown, const K extends string = string>(keys: readonly K[]): Promise<Partial<Record<K, T>>> {
    const found: Partial<Record<K, T>> = {}
    for (const key of keys) {
      const value = await this.get<T>(key)
      if (value !== undefined)
        Object.defineProperty(found, key, { value, enumerable: true, writable: true, configurable: true })
    }
    return found
  }

  async set<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    return this.write(key, value, ttl)
  }

  async mset<T>(entries: ReadonlyArray<{ key: string, value: T, ttl?: number }>): Promise<boolean> {
    // Validated up front so a bad TTL leaves the cache as it was.
    for (const entry of entries)
      expiryForSeconds(entry.ttl === undefined ? this.stdTTL : entry.ttl)
    let all = true
    for (const entry of entries)
      all = this.write(entry.key, entry.value, entry.ttl) && all
    return all
  }

  async del(keys: string | readonly string[]): Promise<number> {
    let deleted = 0
    for (const key of Array.isArray(keys) ? keys : [keys as string]) {
      const fullKey = this.k(key)
      const entry = this.entries.get(fullKey)
      if (entry) {
        this.remove(fullKey, entry)
        deleted++
        this.emit('del', key, entry.value)
      }
    }
    return deleted
  }

  async has(key: string): Promise<boolean> {
    return this.live(this.k(key)) !== undefined
  }

  async flush(): Promise<void> {
    this.resetEntries()
    this.emit('flush')
  }

  async keys(pattern?: string): Promise<string[]> {
    const prefix = this.prefix ? `${this.prefix}:` : ''
    const keys: string[] = []
    for (const fullKey of [...this.entries.keys()]) {
      if (!fullKey.startsWith(prefix) || !this.live(fullKey))
        continue
      const key = fullKey.slice(prefix.length)
      if (pattern === undefined || globMatch(pattern, key))
        keys.push(key)
    }
    return keys
  }

  async getTtl(key: string): Promise<number | undefined> {
    // Same contract as ts-cache: 0 = no expiration, else the expiry in epoch ms.
    return this.live(this.k(key))?.expiresAt
  }

  async ttl(key: string, ttl: number): Promise<boolean> {
    const expiresAt = expiryForSeconds(ttl)
    const entry = this.live(this.k(key))
    if (!entry)
      return false
    this.trackExpiry(entry.expiresAt, expiresAt)
    entry.expiresAt = expiresAt
    return true
  }

  /** Store `value` only if the key is absent or expired; true when it stored. */
  async add<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    if (this.live(this.k(key)))
      return false
    return this.write(key, value, ttl)
  }

  /**
   * Add `amount` to an integer, creating it at `amount` (with the default TTL)
   * when absent or expired; an existing key keeps its expiry. No await between
   * the read and the write, so it is atomic within the process.
   */
  async increment(key: string, amount = 1, ttl?: number): Promise<number> {
    if (!Number.isSafeInteger(amount))
      throw new TypeError(`Cannot increment cache key "${key}" by ${amount}: not an integer`)
    const fullKey = this.k(key)
    const entry = this.live(fullKey)
    if (!entry) {
      this.write(key, amount, ttl)
      return amount
    }
    if (typeof entry.value !== 'number' || !Number.isSafeInteger(entry.value))
      throw new TypeError(`Cannot increment cache key "${key}": its value is not an integer`)
    const next = entry.value + amount
    if (!Number.isSafeInteger(next))
      throw new RangeError(`Cannot increment cache key "${key}": the result is not a safe integer`)
    const size = this.measure(next)
    // Return an oversized result, but evict only its old value. Keeping it
    // would make the next increment start from a stale counter.
    if (this.maxBytes > 0 && size > this.maxBytes) {
      this.evict(fullKey, entry)
      return next
    }
    this.bytes += size - entry.size
    entry.size = size
    entry.value = next
    this.touch(fullKey, entry)
    this.evictUntilWithinLimits()
    return next
  }

  async decrement(key: string, amount = 1): Promise<number> {
    return this.increment(key, -amount)
  }

  async take<T>(key: string): Promise<T | undefined> {
    const fullKey = this.k(key)
    const entry = this.live(fullKey)
    if (!entry) {
      this.misses++
      return undefined
    }
    this.hits++
    this.remove(fullKey, entry)
    return entry.value as T
  }

  async getStats(): Promise<LruCacheStats> {
    let ksize = 0
    for (const fullKey of [...this.entries.keys()]) {
      if (this.live(fullKey))
        ksize += fullKey.length * 2
    }
    return { hits: this.hits, misses: this.misses, keys: this.entries.size, ksize, vsize: this.bytes, evictions: this.evictions }
  }

  async close(): Promise<void> {
    this.resetEntries()
  }
}
