import { describe, expect, test } from 'bun:test'
import type { CacheDriver } from '@stacksjs/types'
import {
  createFailoverCache,
  createLruCache,
  createMemoizedCache,
  createMemoryCache,
  FailoverCacheStore,
  LruCacheStore,
  runWithCacheMemoScope,
} from '../src'

function createAlwaysFailingDriver(label: string): CacheDriver {
  const boom = () => Promise.reject(new Error(`${label} unreachable`))
  return {
    get: boom,
    mget: boom,
    set: boom,
    mset: boom,
    setForever: boom,
    getOrSet: boom,
    del: boom,
    has: boom,
    missing: boom,
    remove: boom,
    deleteMany: boom,
    clear: boom,
    flush: boom,
    keys: boom,
    getTtl: boom,
    ttl: boom,
    take: boom,
    add: boom,
    increment: boom,
    decrement: boom,
    getStats: boom,
    stats: boom,
    close: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    remember: boom,
    rememberForever: boom,
    put: boom,
    forget: boom,
  }
}

describe('@stacksjs/cache deep edge cases', () => {
  test('LRU eviction order, maxKeys: 1 boundary, maxBytes oversize rejection, and option validation', async () => {
    expect(() => new LruCacheStore({ maxKeys: 0 })).toThrow(RangeError)
    expect(() => new LruCacheStore({ maxKeys: -5 })).toThrow(RangeError)
    expect(() => new LruCacheStore({ maxKeys: 1.5 })).toThrow(RangeError)
    expect(() => new LruCacheStore({ maxBytes: -1 })).toThrow(RangeError)
    expect(() => new LruCacheStore({ stdTTL: -1 })).toThrow(RangeError)
    expect(() => new LruCacheStore({ stdTTL: Number.NaN })).toThrow(RangeError)

    // maxKeys: 1 holds at most one key and evicts on every distinct key write
    const evicted: string[] = []
    const tiny = new LruCacheStore({ maxKeys: 1 })
    tiny.on('evict', (k: string) => evicted.push(k))

    await tiny.set('a', 1)
    expect(await tiny.get<number>('a')).toBe(1)
    // Overwriting the same key must NOT count as an eviction
    await tiny.set('a', 2)
    expect(evicted).toEqual([])
    expect(await tiny.get<number>('a')).toBe(2)

    await tiny.set('b', 3)
    expect(evicted).toEqual(['a'])
    expect(await tiny.get('a')).toBeUndefined()
    expect(await tiny.get<number>('b')).toBe(3)
    expect((await tiny.getStats()).evictions).toBe(1)

    // LRU recency: reading 'k1' refreshes it so 'k2' is evicted instead
    const lru = createLruCache({ maxKeys: 2 })
    await lru.set('k1', 'v1')
    await lru.set('k2', 'v2')
    expect(await lru.get<string>('k1')).toBe('v1') // k1 now MRU, k2 is LRU
    await lru.set('k3', 'v3')
    expect(await lru.has('k2')).toBe(false)
    expect(await lru.has('k1')).toBe(true)
    expect(await lru.has('k3')).toBe(true)

    // maxBytes: value larger than total budget is rejected without evicting existing entries
    const byteBounded = createLruCache({ maxKeys: 10, maxBytes: 16 })
    await byteBounded.set('small', 'abcd') // 8 bytes
    const storedHuge = await byteBounded.set('huge', 'x'.repeat(100)) // 200 bytes > 16
    expect(storedHuge).toBe(false)
    expect(await byteBounded.get<string>('small')).toBe('abcd')
    expect(await byteBounded.has('huge')).toBe(false)
  })

  test('TTL = 0 (no expiry), negative, NaN, and Infinity validation on LRU store', async () => {
    const lru = createLruCache({ maxKeys: 10, stdTTL: 60 })

    // ttl = 0 explicitly disables expiration even when stdTTL is set
    await lru.set('forever', 'yes', 0)
    expect(await lru.getTtl('forever')).toBe(0)

    // Negative / NaN / Infinity TTLs throw RangeError and do not corrupt existing state
    await expect(lru.set('bad1', 1, -1)).rejects.toThrow(RangeError)
    await expect(lru.set('bad2', 1, Number.NaN)).rejects.toThrow(RangeError)
    await expect(lru.set('bad3', 1, Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError)
    await expect(lru.ttl('forever', -5)).rejects.toThrow(RangeError)
    await expect(lru.ttl('forever', Number.NaN)).rejects.toThrow(RangeError)

    // Atomic mset validation: bad TTL on second item prevents first item from being written
    await expect(lru.mset([
      { key: 'good-first', value: 1, ttl: 10 },
      { key: 'bad-second', value: 2, ttl: -1 },
    ])).rejects.toThrow(RangeError)
    expect(await lru.has('good-first')).toBe(false)
  })

  test('failover driver handles empty stores error, primary failure -> secondary, and all-fail propagation', async () => {
    expect(() => new FailoverCacheStore([])).toThrow(/at least one store/)

    const transitions: Array<{ failed: number, next: number, op: string }> = []
    const primary = createAlwaysFailingDriver('primary-redis')
    const secondary = createLruCache({ maxKeys: 50 })

    const failover = createFailoverCache([primary, secondary], {
      silent: true,
      onFailover: (_err, failed, next, op) => transitions.push({ failed, next, op }),
    })

    expect(await failover.set('user:1', { name: 'Ada' }, 60)).toBe(true)
    expect(await failover.get<{ name: string }>('user:1')).toEqual({ name: 'Ada' })
    expect(await failover.increment('hits', 3)).toBe(3)
    expect(await failover.decrement('hits', 1)).toBe(2)
    expect(transitions).toEqual([
      { failed: 0, next: 1, op: 'set' },
      { failed: 0, next: 1, op: 'get' },
      { failed: 0, next: 1, op: 'increment' },
      { failed: 0, next: 1, op: 'decrement' },
    ])

    // When BOTH primary and secondary fail, the final store's error propagates
    const allFailTransitions: number[] = []
    const allFail = createFailoverCache(
      [createAlwaysFailingDriver('node-a'), createAlwaysFailingDriver('node-b')],
      {
        silent: true,
        onFailover: (_err, failed) => allFailTransitions.push(failed),
      },
    )
    await expect(allFail.get('anything')).rejects.toThrow('node-b unreachable')
    // Only failed index 0 triggers failover notification (index 1 has no next store)
    expect(allFailTransitions).toEqual([0])

    await failover.close()
    await allFail.close()
  })

  test('flexible() stale-while-revalidate serves fresh, refreshes in background once while stale, swallows refresh errors, and validates bounds', async () => {
    const store = createLruCache({ maxKeys: 20 })

    // Validation errors
    await expect(store.flexible('k', [-1, 10], () => 1)).rejects.toThrow(RangeError)
    await expect(store.flexible('k', [1, Number.NaN], () => 1)).rejects.toThrow(RangeError)
    await expect(store.flexible('k', [1, Number.POSITIVE_INFINITY], () => 1)).rejects.toThrow(RangeError)

    // Cold populate -> fresh hit -> stale window triggers singleflight background refresh
    let calls = 0
    const v1 = await store.flexible('swr-key', [0.04, 1], () => {
      calls++
      return `gen-${calls}`
    })
    expect(v1).toBe('gen-1')
    expect(calls).toBe(1)

    // Immediately still fresh -> no recompute
    const freshHit = await store.flexible('swr-key', [0.04, 1], () => {
      calls++
      return `gen-${calls}`
    })
    expect(freshHit).toBe('gen-1')
    expect(calls).toBe(1)

    // Wait past fresh window (40ms) but inside stale window (1000ms)
    await Bun.sleep(60)

    let releaseRefresh!: () => void
    const refreshGate = new Promise<void>(r => { releaseRefresh = r })
    // Concurrent stale reads both get 'gen-1' immediately and trigger ONLY ONE background refresh
    const [staleA, staleB] = await Promise.all([
      store.flexible('swr-key', [1, 5], async () => {
        calls++
        await refreshGate
        return `gen-${calls}`
      }),
      store.flexible('swr-key', [1, 5], async () => {
        calls++
        await refreshGate
        return `gen-${calls}`
      }),
    ])
    expect(staleA).toBe('gen-1')
    expect(staleB).toBe('gen-1')
    expect(calls).toBe(2)

    releaseRefresh()
    await Bun.sleep(15)
    // Subsequent call sees refreshed value
    const afterRefresh = await store.flexible('swr-key', [1, 5], () => 'should-not-run')
    expect(afterRefresh).toBe('gen-2')

    // Background refresh failure is swallowed cleanly without unhandled rejection
    await store.flexible('swr-err', [0.03, 1], () => 'stable-value')
    await Bun.sleep(50)
    const stillStable = await store.flexible('swr-err', [0.03, 1], async () => {
      throw new Error('background refresh failed')
    })
    expect(stillStable).toBe('stable-value')
    await Bun.sleep(15)
    expect(await store.flexible('swr-err', [1, 5], () => 'fallback')).toBe('stable-value')
  })

  test('memoization caches hits/misses, invalidates on mutations, handles has()->get(), and isolates concurrent AsyncLocalStorage scopes', async () => {
    const backing = createLruCache({ maxKeys: 50 })
    let backingGets = 0
    const origGet = backing.get.bind(backing)
    backing.get = async <T>(key: string): Promise<T | undefined> => {
      backingGets++
      return await origGet<T>(key)
    }

    await backing.set('present', 'alpha')
    const memo = createMemoizedCache(backing)

    // has() on existing key does NOT store the value, so subsequent get() still fetches once then memoizes
    expect(await memo.has('present')).toBe(true)
    expect(backingGets).toBe(0)
    expect(await memo.get<string>('present')).toBe('alpha')
    expect(backingGets).toBe(1)
    expect(await memo.get<string>('present')).toBe('alpha')
    expect(backingGets).toBe(1)

    // has() on missing key memoizes the miss so get() doesn't hit backing store
    expect(await memo.has('absent')).toBe(false)
    expect(await memo.get('absent')).toBeUndefined()
    expect(backingGets).toBe(1)

    // add() failing when backing actually has a value invalidates stale negative memo entry
    await backing.set('absent', 'now-here')
    expect(await memo.add('absent', 'wont-overwrite')).toBe(false)
    expect(await memo.get<string>('absent')).toBe('now-here')

    // increment/decrement/del/take/clearMemo keep memo coherent
    expect(await memo.increment('cnt', 5)).toBe(5)
    expect(await memo.get<number>('cnt')).toBe(5)
    expect(await memo.decrement('cnt', 2)).toBe(3)
    expect(await memo.take<number>('cnt')).toBe(3)
    expect(await memo.get('cnt')).toBeUndefined()

    await memo.set('x', '1')
    expect(await memo.forget('x')).toBe(true)
    expect(await memo.get('x')).toBeUndefined()

    // AsyncLocalStorage isolation across concurrent requests
    await backing.set('req-key', 'initial')
    const [r1, r2] = await Promise.all([
      runWithCacheMemoScope(async () => {
        const mA = backing.memo()
        const first = await mA.get<string>('req-key')
        await Bun.sleep(20)
        // Same scope shares the memoized value even after backing changed
        const second = await backing.memo().get<string>('req-key')
        return [first, second]
      }),
      runWithCacheMemoScope(async () => {
        await Bun.sleep(5)
        await backing.set('req-key', 'updated')
        return await backing.memo().get<string>('req-key')
      }),
    ])
    expect(r1).toEqual(['initial', 'initial'])
    expect(r2).toBe('updated')
  })

  test('overlapping tags flush only target keys, isolate glob/colon tag names, and reject empty tag list', async () => {
    const store = createMemoryCache({ prefix: 'deep-tags' })
    expect(() => store.tags([])).toThrow(/at least one tag/)

    await store.tags(['team:1', 'feed']).put('k-both', 'both-val', 60)
    await store.tags(['team:1']).put('k-team1', 'team1-val', 60)
    await store.tags(['feed']).put('k-feed', 'feed-val', 60)
    // Tag containing wildcard character must NOT match sibling tags
    await store.tags(['team:*']).put('k-glob', 'glob-val', 60)

    const removed = await store.tags(['team:1']).flush()
    expect(removed).toBe(2) // k-both and k-team1
    expect(await store.has('k-both')).toBe(false)
    expect(await store.has('k-team1')).toBe(false)
    expect(await store.get<string>('k-feed')).toBe('feed-val')
    expect(await store.get<string>('k-glob')).toBe('glob-val')

    // Flushing 'feed' afterwards deletes only remaining k-feed cleanly
    const removedFeed = await store.tags(['feed']).flush()
    expect(removedFeed).toBe(1)
    expect(await store.has('k-feed')).toBe(false)
    expect(await store.get<string>('k-glob')).toBe('glob-val')
  })

  test('increment/decrement edge cases: missing key creation, TTL preservation, non-integer and safe-integer overflow rejection', async () => {
    const lru = createLruCache({ maxKeys: 20 })

    // Missing key initializes at amount (including negative via decrement)
    expect(await lru.decrement('balance', 5)).toBe(-5)
    expect(await lru.increment('balance', 10)).toBe(5)

    // Preserves existing TTL on increment
    await lru.set('rate', 1, 120)
    const ttlBefore = await lru.getTtl('rate')
    expect(ttlBefore).toBeGreaterThan(Date.now())
    expect(await lru.increment('rate', 4)).toBe(5)
    expect(await lru.getTtl('rate')).toBe(ttlBefore)

    // Rejects non-integer amount or non-integer stored value
    await expect(lru.increment('rate', 1.5)).rejects.toThrow(TypeError)
    await expect(lru.increment('rate', Number.NaN)).rejects.toThrow(TypeError)

    await lru.set('not-int', 'hello')
    await expect(lru.increment('not-int', 1)).rejects.toThrow(TypeError)
    await lru.set('float-val', 3.14)
    await expect(lru.increment('float-val', 1)).rejects.toThrow(TypeError)

    // Rejects safe integer overflow
    await lru.set('max-int', Number.MAX_SAFE_INTEGER)
    await expect(lru.increment('max-int', 1)).rejects.toThrow(RangeError)
    await lru.set('min-int', Number.MIN_SAFE_INTEGER)
    await expect(lru.decrement('min-int', 1)).rejects.toThrow(RangeError)
  })
})
