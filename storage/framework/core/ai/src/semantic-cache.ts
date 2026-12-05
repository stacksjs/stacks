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
  /** Optional embedding function used for semantic lookup and storage. */
  embedder?: (text: string) => Promise<number[]> | number[]
  /** Clock function for deterministic testing. Default: `Date.now`. */
  now?: () => number
}

export interface SemanticCacheHit<T = string> {
  value: T
  hitType: 'exact' | 'semantic'
  similarity: number
  key: string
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
  get: (key: string, options?: { embedding?: number[], threshold?: number }) => Promise<SemanticCacheHit<T> | undefined>
  set: (key: string, value: T, options?: { embedding?: number[], ttlMs?: number }) => Promise<void>
  wrap: <TArgs extends unknown[]>(fn: (prompt: string, ...rest: TArgs) => Promise<T> | T) => (prompt: string, ...rest: TArgs) => Promise<T>
  stats: () => SemanticCacheStats
  delete: (key: string) => boolean
  clear: () => void
}

interface CacheEntry<T> {
  hash: string
  key: string
  value: T
  embedding?: number[]
  expiresAt?: number
}

function hashPrompt(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

export function createSemanticCache<T = string>(options: SemanticCacheOptions = {}): SemanticCache<T> {
  const defaultThreshold = Number.isFinite(options.threshold) ? options.threshold! : 0.92
  const maxEntries = Number.isFinite(options.maxEntries) ? Math.max(1, Math.floor(options.maxEntries!)) : 500
  const defaultTtlMs = options.ttlMs !== undefined && Number.isFinite(options.ttlMs) ? options.ttlMs : undefined
  const embedder = options.embedder
  const now = options.now ?? Date.now

  // Map preserves insertion order; we delete+reinsert on access for O(1) LRU.
  const entries = new Map<string, CacheEntry<T>>()

  let exactHits = 0
  let semanticHits = 0
  let misses = 0
  let evictions = 0

  function isExpired(entry: CacheEntry<T>, timestamp: number): boolean {
    return entry.expiresAt !== undefined && timestamp >= entry.expiresAt
  }

  function touch(entry: CacheEntry<T>): void {
    entries.delete(entry.hash)
    entries.set(entry.hash, entry)
  }

  function evictIfNeeded(): void {
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value
      if (oldestKey === undefined)
        break
      entries.delete(oldestKey)
      evictions++
    }
  }

  async function resolveEmbedding(key: string, provided?: number[]): Promise<number[] | undefined> {
    if (provided)
      return provided
    if (!embedder)
      return undefined
    return await embedder(key)
  }

  async function get(
    key: string,
    getOptions: { embedding?: number[], threshold?: number } = {},
  ): Promise<SemanticCacheHit<T> | undefined> {
    const timestamp = now()
    const hash = hashPrompt(key)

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

    // 2. Cosine-similarity lookup across cached embeddings
    const queryEmbedding = await resolveEmbedding(key, getOptions.embedding)
    if (queryEmbedding && queryEmbedding.length > 0) {
      const threshold = getOptions.threshold !== undefined && Number.isFinite(getOptions.threshold)
        ? getOptions.threshold
        : defaultThreshold
      let bestEntry: CacheEntry<T> | undefined
      let bestSimilarity = Number.NEGATIVE_INFINITY
      const expiredHashes: string[] = []

      for (const entry of entries.values()) {
        if (isExpired(entry, timestamp)) {
          expiredHashes.push(entry.hash)
          continue
        }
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
    setOptions: { embedding?: number[], ttlMs?: number } = {},
  ): Promise<void> {
    const hash = hashPrompt(key)
    const embedding = await resolveEmbedding(key, setOptions.embedding)
    const ttl = setOptions.ttlMs !== undefined && Number.isFinite(setOptions.ttlMs)
      ? setOptions.ttlMs
      : defaultTtlMs
    const expiresAt = ttl !== undefined ? now() + ttl : undefined

    const entry: CacheEntry<T> = {
      hash,
      key,
      value,
      ...(embedding ? { embedding } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    }

    entries.delete(hash)
    entries.set(hash, entry)
    evictIfNeeded()
  }

  function wrap<TArgs extends unknown[]>(
    fn: (prompt: string, ...rest: TArgs) => Promise<T> | T,
  ): (prompt: string, ...rest: TArgs) => Promise<T> {
    return async (prompt: string, ...rest: TArgs): Promise<T> => {
      const hash = hashPrompt(prompt)
      const timestamp = now()
      const exact = entries.get(hash)
      if (exact && !isExpired(exact, timestamp)) {
        touch(exact)
        exactHits++
        return exact.value
      }

      // Compute embedding once on exact miss so both semantic lookup and set reuse it
      const embedding = embedder ? await embedder(prompt) : undefined
      const hit = await get(prompt, { embedding })
      if (hit)
        return hit.value

      const computed = await fn(prompt, ...rest)
      await set(prompt, computed, { embedding })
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

  function remove(key: string): boolean {
    return entries.delete(hashPrompt(key))
  }

  function clear(): void {
    entries.clear()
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
