/**
 * Semantic / Prompt Cache
 *
 * Combines an O(1) exact-hash fast path with cosine-similarity vector lookup
 * over cached embeddings, LRU eviction, optional TTL expiration, and a `wrap()`
 * helper for caching LLM calls transparently.
 */
import { createHash } from 'node:crypto'
import { cosineSimilarity } from './search'

export interface SemanticCacheOptions {
  /** Minimum cosine similarity `[0, 1]` required for a semantic cache hit. Default: 0.92. */
  threshold?: number
  /** Maximum cached entries before LRU eviction. Default: 500. */
  maxEntries?: number
  /** Optional time-to-live in milliseconds for cache entries. */
  ttlMs?: number
  /** Optional default tenant/partition scope for exact and semantic lookups. */
  scope?: string
  /** Alias for `scope`. */
  namespace?: string
  /** Optional embedding function used for semantic lookup and storage. */
  embedder?: (text: string) => Promise<number[]> | number[]
  /** Clock function for deterministic testing. Default: `Date.now`. */
  now?: () => number
}

export interface SemanticCacheScopeOptions {
  /** Partition scope enforced on both exact and semantic lookups. */
  scope?: string
  /** Alias for `scope`. */
  namespace?: string
}

export interface SemanticCacheWrapOptions<TArgs extends unknown[] = unknown[]> extends SemanticCacheScopeOptions {
  /** Derive a custom cache key from `(prompt, ...rest)`. */
  keyExtractor?: (prompt: string, ...rest: TArgs) => string
  /** Derive a tenant/partition scope from `(prompt, ...rest)`. */
  scopeExtractor?: (prompt: string, ...rest: TArgs) => string | undefined
  /** Optional per-wrapper TTL override in milliseconds. */
  ttlMs?: number
  /** Optional per-wrapper similarity threshold override. */
  threshold?: number
}

export type SemanticCacheHitType = 'exact' | 'semantic'

export type SemanticCacheHit<T = string> =
  | {
    value: T
    hitType: 'exact'
    similarity: 1
    key: string
  }
  | {
    value: T
    hitType: 'semantic'
    similarity: number
    key: string
  }

export interface SemanticCacheGetOptions extends SemanticCacheScopeOptions {
  embedding?: readonly number[]
  threshold?: number
}

export interface SemanticCacheSetOptions extends SemanticCacheScopeOptions {
  embedding?: readonly number[]
  ttlMs?: number
}

export interface SemanticCacheStats {
  size: number
  hits: number
  exactHits: number
  semanticHits: number
  misses: number
  evictions: number
  hitRate: number
}

export interface SemanticCache<T = string> {
  get: (key: string, options?: SemanticCacheGetOptions) => Promise<SemanticCacheHit<T> | undefined>
  set: (key: string, value: T, options?: SemanticCacheSetOptions) => Promise<void>
  wrap: <TArgs extends unknown[]>(
    fn: (prompt: string, ...rest: TArgs) => Promise<T> | T,
    options?: SemanticCacheWrapOptions<TArgs>,
  ) => (prompt: string, ...rest: TArgs) => Promise<T>
  stats: () => SemanticCacheStats
  delete: (key: string, options?: SemanticCacheScopeOptions) => boolean
  clear: () => void
}

interface CacheEntry<T> {
  hash: string
  scope: string
  key: string
  value: T
  embedding?: readonly number[]
  expiresAt?: number
}

function hashPrompt(scope: string, key: string): string {
  return createHash('sha256').update(`${scope.length}:${scope}\0${key}`).digest('hex')
}

function canonicalizeValue(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null)
    return 'null'
  if (value === undefined)
    return 'undefined'

  const type = typeof value
  if (type === 'string' || type === 'number' || type === 'boolean')
    return JSON.stringify(value)
  if (type === 'bigint')
    return `"${value}n"`
  if (type === 'symbol')
    return JSON.stringify(String(value))
  if (type === 'function')
    return `"[Function ${(value as { name?: string }).name || 'anonymous'}]"`

  const obj = value as object
  if (seen.has(obj))
    return '"[Circular]"'
  if (obj instanceof Date)
    return JSON.stringify(`Date:${Number.isNaN(obj.getTime()) ? 'Invalid' : obj.toISOString()}`)
  if (obj instanceof RegExp)
    return JSON.stringify(`RegExp:${obj.toString()}`)
  if (typeof AbortSignal !== 'undefined' && obj instanceof AbortSignal)
    return '"[AbortSignal]"'

  seen.add(obj)

  try {
    if (Array.isArray(obj))
      return `[${obj.map(item => canonicalizeValue(item, seen)).join(',')}]`

    if (obj instanceof Map) {
      const entries = [...obj.entries()]
        .map(([k, v]) => `${canonicalizeValue(k, seen)}:${canonicalizeValue(v, seen)}`)
        .sort()
      return `Map{${entries.join(',')}}`
    }

    if (obj instanceof Set) {
      const items = [...obj.values()].map(v => canonicalizeValue(v, seen)).sort()
      return `Set[${items.join(',')}]`
    }

    const record = obj as Record<string, unknown>
    const keys = Object.keys(record).sort()
    const parts: string[] = []

    for (const k of keys) {
      const v = record[k]
      if (v === undefined)
        continue

      parts.push(`${JSON.stringify(k)}:${canonicalizeValue(v, seen)}`)
    }

    return `{${parts.join(',')}}`
  }
  finally {
    seen.delete(obj)
  }
}

export function createSemanticCache<T = string>(options: SemanticCacheOptions = {}): SemanticCache<T> {
  const defaultThreshold = Number.isFinite(options.threshold) ? options.threshold! : 0.92
  const maxEntries = Number.isFinite(options.maxEntries) ? Math.max(1, Math.floor(options.maxEntries!)) : 500
  const defaultTtlMs = options.ttlMs !== undefined && Number.isFinite(options.ttlMs) ? options.ttlMs : undefined
  const defaultScope = options.scope ?? options.namespace ?? ''
  const embedder = options.embedder
  const now = options.now ?? Date.now

  // Map preserves insertion order; we delete+reinsert on access for O(1) LRU.
  const entries = new Map<string, CacheEntry<T>>()

  // A deletion can leave this hint early, never late. Only scan at capacity when due.
  let nextExpiry = Number.POSITIVE_INFINITY
  let exactHits = 0
  let semanticHits = 0
  let misses = 0
  let evictions = 0

  function resolveScope(scopeOptions?: SemanticCacheScopeOptions): string {
    return scopeOptions?.scope ?? scopeOptions?.namespace ?? defaultScope
  }

  function isExpired(entry: CacheEntry<T>, timestamp: number): boolean {
    return entry.expiresAt !== undefined && timestamp >= entry.expiresAt
  }

  function touch(entry: CacheEntry<T>): void {
    entries.delete(entry.hash)
    entries.set(entry.hash, entry)
  }

  function evictIfNeeded(): void {
    if (entries.size <= maxEntries)
      return

    const timestamp = now()

    if (nextExpiry <= timestamp) {
      nextExpiry = Number.POSITIVE_INFINITY

      for (const [hash, entry] of entries) {
        if (isExpired(entry, timestamp))
          entries.delete(hash)
        else if (entry.expiresAt !== undefined)
          nextExpiry = Math.min(nextExpiry, entry.expiresAt)
      }
    }

    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value
      if (oldestKey === undefined)
        break

      entries.delete(oldestKey)
      evictions++
    }
  }

  async function resolveEmbedding(key: string, provided?: readonly number[]): Promise<readonly number[] | undefined> {
    if (provided)
      return provided
    if (!embedder)
      return undefined

    return await embedder(key)
  }

  async function get(
    key: string,
    getOptions: SemanticCacheGetOptions = {},
  ): Promise<SemanticCacheHit<T> | undefined> {
    const timestamp = now()
    const scope = resolveScope(getOptions)
    const hash = hashPrompt(scope, key)

    // 1. O(1) exact-hash fast path (never calls embedder!)
    const exact = entries.get(hash)

    if (exact) {
      if (isExpired(exact, timestamp)) {
        entries.delete(hash)
      }
      else {
        touch(exact)
        exactHits++
        return {
          value: exact.value,
          hitType: 'exact',
          similarity: 1,
          key: exact.key,
        }
      }
    }

    // 2. Cosine-similarity lookup across cached embeddings within the SAME scope
    const queryEmbedding = await resolveEmbedding(key, getOptions.embedding)

    if (queryEmbedding && queryEmbedding.length > 0) {
      const threshold = getOptions.threshold !== undefined && Number.isFinite(getOptions.threshold)
        ? getOptions.threshold
        : defaultThreshold
      let bestEntry: CacheEntry<T> | undefined
      let bestSimilarity = Number.NEGATIVE_INFINITY
      const expiredHashes: string[] = []
      const lookupTime = now()

      for (const entry of entries.values()) {
        if (isExpired(entry, lookupTime)) {
          expiredHashes.push(entry.hash)
          continue
        }

        if (entry.scope !== scope)
          continue
        if (!entry.embedding || entry.embedding.length !== queryEmbedding.length)
          continue

        const sim = cosineSimilarity(queryEmbedding, entry.embedding)

        if (sim >= threshold && sim > bestSimilarity) {
          bestSimilarity = sim
          bestEntry = entry
        }
      }

      for (const expiredHash of expiredHashes)
        entries.delete(expiredHash)

      if (bestEntry) {
        touch(bestEntry)
        semanticHits++
        return {
          value: bestEntry.value,
          hitType: 'semantic',
          similarity: bestSimilarity,
          key: bestEntry.key,
        }
      }
    }

    misses++
    return undefined
  }

  async function set(
    key: string,
    value: T,
    setOptions: SemanticCacheSetOptions = {},
  ): Promise<void> {
    const scope = resolveScope(setOptions)
    const hash = hashPrompt(scope, key)
    const ttl = setOptions.ttlMs !== undefined && Number.isFinite(setOptions.ttlMs)
      ? setOptions.ttlMs
      : defaultTtlMs

    // Never insert immediately-expired entries when ttlMs <= 0
    if (ttl !== undefined && ttl <= 0) {
      entries.delete(hash)
      return
    }

    const embedding = await resolveEmbedding(key, setOptions.embedding)
    const expiresAt = ttl !== undefined ? now() + ttl : undefined

    const entry: CacheEntry<T> = {
      hash,
      scope,
      key,
      value,
      ...(embedding ? { embedding } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    }

    entries.delete(hash)
    entries.set(hash, entry)
    if (expiresAt !== undefined)
      nextExpiry = Math.min(nextExpiry, expiresAt)
    evictIfNeeded()
  }

  function wrap<TArgs extends unknown[]>(
    fn: (prompt: string, ...rest: TArgs) => Promise<T> | T,
    wrapOptions: SemanticCacheWrapOptions<TArgs> = {},
  ): (prompt: string, ...rest: TArgs) => Promise<T> {
    return async (prompt: string, ...rest: TArgs): Promise<T> => {
      const baseScope = wrapOptions.scopeExtractor
        ? (wrapOptions.scopeExtractor(prompt, ...rest) ?? resolveScope(wrapOptions))
        : resolveScope(wrapOptions)

      let cacheKey: string
      let effectiveScope = baseScope

      if (wrapOptions.keyExtractor) {
        cacheKey = wrapOptions.keyExtractor(prompt, ...rest)
      }
      else if (rest.length > 0) {
        // Fold canonicalized `...rest` into both exact key and semantic partition
        // so calls with different options/tenants never collide on exact OR semantic lookups.
        const argsCanonical = canonicalizeValue(rest)
        const argsHash = createHash('sha256').update(argsCanonical).digest('hex')
        cacheKey = `${prompt}\0args:${argsHash}`
        effectiveScope = `${baseScope}\0args:${argsHash}`
      }
      else {
        cacheKey = prompt
      }

      const hash = hashPrompt(effectiveScope, cacheKey)
      const timestamp = now()
      const exact = entries.get(hash)

      if (exact && !isExpired(exact, timestamp)) {
        touch(exact)
        exactHits++
        return exact.value
      }

      // Compute embedding once on exact miss so both semantic lookup and set reuse it
      const embedding = embedder ? await embedder(prompt) : undefined
      const hit = await get(cacheKey, {
        scope: effectiveScope,
        embedding,
        ...(wrapOptions.threshold !== undefined ? { threshold: wrapOptions.threshold } : {}),
      })
      if (hit)
        return hit.value

      const computed = await fn(prompt, ...rest)
      await set(cacheKey, computed, {
        scope: effectiveScope,
        embedding,
        ...(wrapOptions.ttlMs !== undefined ? { ttlMs: wrapOptions.ttlMs } : {}),
      })
      return computed
    }
  }

  function stats(): SemanticCacheStats {
    const hits = exactHits + semanticHits
    const total = hits + misses
    return {
      size: entries.size,
      hits,
      exactHits,
      semanticHits,
      misses,
      evictions,
      hitRate: total > 0 ? hits / total : 0,
    }
  }

  function remove(key: string, deleteOptions: SemanticCacheScopeOptions = {}): boolean {
    const scope = resolveScope(deleteOptions)
    return entries.delete(hashPrompt(scope, key))
  }

  function clear(): void {
    entries.clear()
    nextExpiry = Number.POSITIVE_INFINITY
    exactHits = 0
    semanticHits = 0
    misses = 0
    evictions = 0
  }

  return {
    get,
    set,
    wrap,
    stats,
    delete: remove,
    clear,
  }
}
