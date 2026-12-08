import { describe, expect, it } from 'bun:test'
import { FailoverCacheStore } from '../src/drivers/failover'
import { StacksCache } from '../src/drivers/index'
import { SqliteCacheStore } from '../src/drivers/sqlite'
import { createMemoizedCache } from '../src/memo'

describe('cache audit hardening', () => {
  it('FailoverCacheStore rethrows TypeError/RangeError without failing over and forwards compareAndDelete', async () => {
    const primary = new SqliteCacheStore({ path: ':memory:' })
    const secondary = new SqliteCacheStore({ path: ':memory:' })
    let failoverCount = 0

    const failover = new FailoverCacheStore([primary, secondary], {
      silent: true,
      onFailover: () => { failoverCount++ },
    })

    // Non-integer increment throws TypeError — must NOT trigger failover!
    await expect(failover.increment('hits', 1.5)).rejects.toThrow(TypeError)
    expect(failoverCount).toBe(0)

    // Atomic compareAndDelete forwards through FailoverCacheStore
    await failover.set('lock:job', 'owner-1', 60)
    expect(await failover.compareAndDelete('lock:job', 'wrong-owner')).toBe(false)
    expect(await failover.get('lock:job')).toBe('owner-1')
    expect(await failover.compareAndDelete('lock:job', 'owner-1')).toBe(true)
    expect(await failover.get('lock:job')).toBeUndefined()

    await failover.close()
  })

  it('StacksCache.flexible() enforces inflightTimeoutMs and unblocks subsequent callers', async () => {
    const store = new SqliteCacheStore({ path: ':memory:' })
    const cache = new StacksCache(store, { inflightTimeoutMs: 40 })

    try {
      await expect(
        cache.flexible('hung-key', [5, 10], () => new Promise(() => {})),
      ).rejects.toThrow(/timed out/)

      // Key is not wedged: next caller succeeds cleanly
      const val = await cache.flexible('hung-key', [5, 10], async () => 'recovered')
      expect(val).toBe('recovered')
    }
    finally {
      await store.close()
    }
  })

  it('MemoizedCache respects TTL expiration and evicts on failed set() or undefined', async () => {
    let backingVal: unknown = 'v1'
    let failSet = false
    const fakeStore = {
      get: async () => backingVal,
      mget: async () => ({}),
      set: async (_k: string, v: unknown) => {
        if (failSet) return false
        backingVal = v
        return true
      },
      mset: async () => true,
      setForever: async (_k: string, v: unknown) => { backingVal = v; return true },
      getOrSet: async () => backingVal,
      remember: async () => backingVal,
      rememberForever: async () => backingVal,
      del: async () => 1,
      delete: async () => 1,
      forget: async () => true,
      has: async () => backingVal !== undefined,
      missing: async () => backingVal === undefined,
      remove: async () => {},
      deleteMany: async () => 0,
      clear: async () => {},
      flush: async () => {},
      keys: async () => [],
      getTtl: async () => undefined,
      ttl: async () => true,
      take: async () => backingVal,
      add: async () => true,
      increment: async () => 1,
      decrement: async () => 0,
      getStats: async () => ({ hits: 0, misses: 0, keys: 0, size: 0 }),
      stats: async () => ({ hits: 0, misses: 0, keys: 0, size: 0 }),
      close: async () => {},
      disconnect: async () => {},
    }

    const memo = createMemoizedCache(fakeStore as any)
    await memo.set('k', 'short-lived', 0.03)
    expect(await memo.get('k')).toBe('short-lived')

    // After TTL expires, memo re-fetches from backing store
    backingVal = 'fresh-from-store'
    await Bun.sleep(45)
    expect(await memo.get('k')).toBe('fresh-from-store')

    // Failed set() evicts stale memo entry
    failSet = true
    expect(await memo.set('k', 'should-not-stick', 60)).toBe(false)
    backingVal = 'after-failed-set'
    expect(await memo.get('k')).toBe('after-failed-set')

    // set(key, undefined) does not poison memo with a positive found entry
    failSet = false
    await memo.set('k', undefined)
    backingVal = 'reloaded'
    expect(await memo.get('k')).toBe('reloaded')
  })
})
