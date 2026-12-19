// stacksjs/stacks#3575. A bounded in-process cache must evict, never throw:
// ts-cache's memory driver threw "Cache max keys amount exceeded" at
// `maxKeys`, which turns a full hot-path cache into request errors.

import { describe, expect, setSystemTime, test } from 'bun:test'
import { cacheFromConfig, createCache, createLruCache, createMemoryCache, LruCacheStore } from '../src/drivers'

describe('the lru driver', () => {
  test('promotes counters on both increment and decrement before capacity eviction', async () => {
    for (const operation of ['increment', 'decrement'] as const) {
      const cache = createLruCache({ maxKeys: 2 })
      const tagged = cache.tags(['counters'])
      await tagged.set('counter', 5)
      await cache.set('older', 1)
      await cache[operation]('counter')
      await cache.set('new', 2)
      expect(await cache.keys()).toEqual(['counter', 'new'])
      await tagged.flush()
      expect(await cache.keys()).toEqual(['new'])
    }

    const bytes = createLruCache({ maxBytes: 4 })
    await bytes.set('counter', 9)
    await bytes.set('older', 1)
    await bytes.increment('counter')
    expect(await bytes.keys()).toEqual(['counter'])
  })

  test('preserves the prior value, expiry, order and stats when a replacement fails', async () => {
    const store = new LruCacheStore({ maxBytes: 20 })
    await store.set('key', 'valid', 60)
    await store.set('other', 1)
    const expiry = await store.getTtl('key')
    const stats = await store.getStats()

    await expect(store.set('key', { f: () => 1 })).rejects.toThrow()
    expect(await store.getStats()).toEqual(stats)
    expect(await store.set('key', 'too large to cache')).toBe(false)
    expect(await store.getStats()).toEqual(stats)
    expect(await store.keys()).toEqual(['key', 'other'])
    expect(await store.getTtl('key')).toBe(expiry)
    expect(await store.get('key')).toBe('valid')
  })

  test('recalculates counter sizes and discards a result that cannot fit the byte budget', async () => {
    const tiny = createLruCache({ maxBytes: 2 })
    const memo = tiny.memo()
    await memo.set('a', 9)
    expect(await memo.increment('a')).toBe(10)
    expect(await tiny.has('a')).toBe(false)
    expect(await memo.get('a')).toBeUndefined()
    expect(await tiny.stats()).toMatchObject({ keys: 0, size: 0, evictions: 1 })

    const store = new LruCacheStore({ maxBytes: 4 })
    await store.set('other', 1)
    await store.set('count', 9, 60)
    const expiry = await store.getTtl('count')
    expect(await store.increment('count')).toBe(10)
    expect(await store.keys()).toEqual(['count'])
    expect(await store.getTtl('count')).toBe(expiry)
    expect(await store.getStats()).toMatchObject({ keys: 1, vsize: 4, evictions: 1 })
    expect(await store.decrement('count')).toBe(9)
    expect((await store.getStats()).vsize).toBe(2)
    await store.set('other', 1)
    expect(await store.decrement('count', 109)).toBe(-100)
    expect(await store.keys()).toEqual(['other'])
    expect(await store.getStats()).toMatchObject({ keys: 1, vsize: 2, evictions: 2 })
  })

  test('reclaims entries whose TTL was assigned or shortened before evicting live keys', async () => {
    const start = Date.now()
    try {
      const cache = createLruCache({ maxKeys: 2 })
      for (const ttl of [0, 60]) {
        setSystemTime(new Date(start))
        await cache.set('live', 1, 5)
        await cache.ttl('live', 0)
        await cache.set('old', 2, ttl)
        expect(await cache.ttl('old', 0.05)).toBe(true)
        setSystemTime(new Date(start + 50))
        await cache.set('new', 3)
        expect(await cache.keys()).toEqual(['live', 'new'])
        expect((await cache.stats()).evictions).toBe(0)
        await cache.flush()
      }
    }
    finally {
      setSystemTime()
    }
  })

  test('evicts the least recently used entry beyond maxKeys and never throws', async () => {
    const cache = createCache('lru', { maxKeys: 2 })
    await cache.set('a', 1)
    await cache.set('b', 2)
    expect(await cache.get('a')).toBe(1) // a is now the most recently used
    expect(await cache.set('c', 3)).toBe(true)

    expect(await cache.get('b')).toBeUndefined()
    expect(await cache.get('a')).toBe(1)
    expect(await cache.get('c')).toBe(3)
    expect((await cache.keys()).sort()).toEqual(['a', 'c'])
  })

  test('evicts in least-recently-used order across many writes', async () => {
    const store = new LruCacheStore({ maxKeys: 3 })
    const evicted: string[] = []
    store.on('evict', (key: string) => evicted.push(key))
    for (const key of ['a', 'b', 'c'])
      await store.set(key, key)
    await store.get('a')
    await store.set('b', 'b2') // overwriting is use too
    await store.set('d', 'd')
    await store.set('e', 'e')
    expect(evicted).toEqual(['c', 'a'])
    expect((await store.keys()).sort()).toEqual(['b', 'd', 'e'])
  })

  test('stats() reports hits, misses and evictions', async () => {
    const cache = createLruCache({ maxKeys: 1 })
    await cache.set('a', 1)
    await cache.get('a')
    await cache.get('missing')
    await cache.set('b', 2)
    const stats = await cache.stats()
    expect(stats).toMatchObject({ hits: 1, misses: 1, evictions: 1, keys: 1 })
    expect(stats.hitRate).toBe(0.5)
    expect(await cache.getStats()).toEqual(stats)
  })

  test('expires entries by TTL, and an expired entry is evicted before a live one', async () => {
    const now = Date.now()
    try {
      setSystemTime(new Date(now))
      const cache = createLruCache({ maxKeys: 2, stdTTL: 60 })
      await cache.set('short', 's', 1)
      await cache.set('long', 'l')
      setSystemTime(new Date(now + 1500))
      expect(await cache.has('short')).toBe(false)
      expect(await cache.get('long')).toBe('l')

      await cache.set('x', 'x', 1)
      setSystemTime(new Date(now + 3000))
      await cache.set('y', 'y')
      // `x` had expired, so filling the cache cost no live entry.
      expect(await cache.get('long')).toBe('l')
      expect((await cache.stats()).evictions).toBe(0)

      setSystemTime(new Date(now + 61_000))
      expect(await cache.get('long')).toBeUndefined()
    }
    finally {
      setSystemTime()
    }
  })

  test('maxBytes bounds the estimated size of the values', async () => {
    const store = new LruCacheStore({ maxKeys: 100, maxBytes: 100 })
    await store.set('a', 'x'.repeat(20)) // 40 bytes
    await store.set('b', 'x'.repeat(20)) // 80
    await store.set('c', 'x'.repeat(20)) // 120 -> evicts a
    expect(await store.has('a')).toBe(false)
    expect(await store.has('b')).toBe(true)
    expect((await store.getStats()).vsize).toBe(80)

    // A value bigger than the whole budget is not cached, and evicts nothing.
    expect(await store.set('huge', 'x'.repeat(100))).toBe(false)
    expect(await store.has('huge')).toBe(false)
    expect((await store.keys()).sort()).toEqual(['b', 'c'])
  })

  test('takes a custom size estimator', async () => {
    const store = new LruCacheStore({ maxKeys: 100, maxBytes: 10, sizeOf: value => (value as { bytes: number }).bytes })
    await store.set('a', { bytes: 6 })
    await store.set('b', { bytes: 6 })
    expect(await store.keys()).toEqual(['b'])
  })

  test('clones by default and keeps prefixes apart', async () => {
    const store = new LruCacheStore({ prefix: 'one' })
    const value = { n: 1 }
    await store.set('k', value)
    value.n = 2
    expect(await store.get('k')).toEqual({ n: 1 })
    expect(await store.keys('k*')).toEqual(['k'])
  })

  test('rejects a maxKeys it cannot honour', () => {
    expect(() => createLruCache({ maxKeys: 0 })).toThrow(RangeError)
  })

  test('is selected by config/cache.ts', async () => {
    const cache = cacheFromConfig({ driver: 'lru', maxKeys: 1, drivers: { lru: { maxBytes: 1000 } } })
    await cache.set('a', 1)
    await cache.set('b', 2)
    expect(await cache.keys()).toEqual(['b'])
  })
})

describe('the memory driver at capacity', () => {
  test('evicts instead of throwing when maxKeys is set', async () => {
    const cache = createMemoryCache({ maxKeys: 2 })
    await cache.set('a', 1)
    await cache.set('b', 2)
    await expect(cache.set('c', 3)).resolves.toBe(true)
    expect(await cache.get('a')).toBeUndefined()
    expect((await cache.keys()).sort()).toEqual(['b', 'c'])
    expect((await cache.stats()).evictions).toBe(1)
  })

  test('stays unbounded without maxKeys', async () => {
    const cache = createMemoryCache()
    for (let i = 0; i < 50; i++)
      await cache.set(`k${i}`, i)
    expect(await cache.keys()).toHaveLength(50)
    expect((await cache.stats()).evictions).toBe(0)
  })
})
