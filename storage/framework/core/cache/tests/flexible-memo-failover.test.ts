import { describe, expect, it, spyOn } from 'bun:test'
import {
  cache,
  cacheFromConfig,
  createCache,
  createFailoverCache,
  createMemoryCache,
  createLruCache,
  runWithCacheMemoScope,
  StacksCache,
} from '../src'
import type { CacheBackend } from '../src'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function makeFailingBackend(errorMessage = 'primary down'): CacheBackend {
  const fail = async (): Promise<never> => {
    throw new Error(errorMessage)
  }
  return {
    get: fail,
    mget: fail,
    set: fail,
    mset: fail,
    del: fail,
    has: fail,
    flush: fail,
    keys: fail,
    getTtl: fail,
    ttl: fail,
    take: fail,
    add: fail,
    increment: fail,
    decrement: fail,
    getStats: fail,
    close: async () => {},
    emit: () => false,
  }
}

describe('cache.flexible() (Stale-While-Revalidate)', () => {
  it('serves fresh values without recomputing, serves stale while refreshing once in background, and recomputes when fully expired', async () => {
    const store = createMemoryCache()
    let calls = 0
    let version = 1

    // 1. Cold miss awaits callback
    const first = await store.flexible('swr-key', [0.06, 0.3], async () => {
      calls++
      return `v${version}`
    })
    expect(first).toBe('v1')
    expect(calls).toBe(1)

    // 2. Fresh hit returns immediately without calling callback
    const second = await store.flexible('swr-key', [0.06, 0.3], async () => {
      calls++
      return 'should-not-run'
    })
    expect(second).toBe('v1')
    expect(calls).toBe(1)

    // 3. Wait past fresh window (60ms) but inside stale window (300ms)
    await sleep(80)
    version = 2

    // Concurrent callers during stale window all receive stale 'v1' immediately
    // and trigger ONLY ONE background refresh
    let refreshCalls = 0
    const refreshCb = async (): Promise<string> => {
      refreshCalls++
      await sleep(30)
      return `v${version}`
    }
    const [s1, s2, s3] = await Promise.all([
      store.flexible('swr-key', [0.06, 0.3], refreshCb),
      store.flexible('swr-key', [0.06, 0.3], refreshCb),
      store.flexible('swr-key', [0.06, 0.3], refreshCb),
    ])
    expect(s1).toBe('v1')
    expect(s2).toBe('v1')
    expect(s3).toBe('v1')
    expect(refreshCalls).toBe(1)

    // Wait for background refresh to complete
    await sleep(50)

    // Next read sees fresh v2
    const afterRefresh = await store.flexible('swr-key', [0.06, 0.3], async () => 'v3')
    expect(afterRefresh).toBe('v2')

    // 4. Wait past full stale window (>300ms) so entry expires completely
    await sleep(350)
    const afterExpiry = await store.flexible('swr-key', [0.06, 0.3], async () => 'v3-fresh')
    expect(afterExpiry).toBe('v3-fresh')
  })

  it('catches background refresh errors safely without failing stale reads', async () => {
    const store = createMemoryCache()
    const initial = await store.flexible('swr-err', [0.04, 0.4], () => 'good')
    expect(initial).toBe('good')

    await sleep(60)

    const stale = await store.flexible('swr-err', [0.04, 0.4], async () => {
      throw new Error('upstream exploded')
    })
    expect(stale).toBe('good')

    await sleep(30)
    // Previous stale value is still intact (not overwritten with undefined)
    const next = await store.flexible('swr-err', [0.04, 0.4], () => 'recovered')
    expect(next).toBe('good')
    await sleep(30)
    expect(await store.flexible('swr-err', [0.04, 0.4], () => 'noop')).toBe('recovered')
  })

  it('works via the cache facade', async () => {
    const key = `facade-flex-${Date.now()}`
    const val = await cache.flexible(key, [5, 30], () => 'facade-swr')
    expect(val).toBe('facade-swr')
    await cache.forget(key)
  })
})

describe('cache.memo() (per-request memoization)', () => {
  it('memoizes repeated get, mget, has, and remember calls and updates/invalidates on mutations', async () => {
    const store = createMemoryCache()
    await store.set('user:1', { name: 'Ada' })
    await store.set('user:2', { name: 'Grace' })

    const getSpy = spyOn(store, 'get')
    const hasSpy = spyOn(store, 'has')
    const mgetSpy = spyOn(store, 'mget')

    const memo = store.memo()

    // Repeated get hits underlying store once
    expect(await memo.get('user:1')).toEqual({ name: 'Ada' })
    expect(await memo.get('user:1')).toEqual({ name: 'Ada' })
    expect(await memo.has('user:1')).toBe(true)
    expect(getSpy).toHaveBeenCalledTimes(1)
    expect(hasSpy).toHaveBeenCalledTimes(0)

    // Missing key is also memoized
    expect(await memo.get('missing-key')).toBeUndefined()
    expect(await memo.get('missing-key')).toBeUndefined()
    expect(await memo.has('missing-key')).toBe(false)
    expect(getSpy).toHaveBeenCalledTimes(2)

    // mget only fetches uncached keys
    const multi = await memo.mget(['user:1', 'user:2', 'missing-key'])
    expect(multi).toEqual({ 'user:1': { name: 'Ada' }, 'user:2': { name: 'Grace' } })
    expect(mgetSpy).toHaveBeenCalledTimes(1)
    expect(mgetSpy).toHaveBeenCalledWith(['user:2'])

    // set / put updates memo immediately
    await memo.put('user:1', { name: 'Ada Lovelace' })
    expect(await memo.get('user:1')).toEqual({ name: 'Ada Lovelace' })
    expect(getSpy).toHaveBeenCalledTimes(2)

    // increment / decrement updates memo immediately
    await memo.set('counter', 10)
    expect(await memo.increment('counter', 5)).toBe(15)
    expect(await memo.get('counter')).toBe(15)
    expect(await memo.decrement('counter', 3)).toBe(12)
    expect(await memo.get('counter')).toBe(12)
    expect(getSpy).toHaveBeenCalledTimes(2)

    // forget / del invalidates memo
    await memo.forget('user:1')
    expect(await memo.get('user:1')).toBeUndefined()
    expect(getSpy).toHaveBeenCalledTimes(3)

    // remember hits memo on subsequent calls
    let computed = 0
    expect(await memo.remember('rem', 60, () => ++computed)).toBe(1)
    expect(await memo.remember('rem', 60, () => ++computed)).toBe(1)
    expect(computed).toBe(1)

    // flush / clear wipes memo layer
    await memo.flush()
    expect(memo.memoSize).toBe(0)
    expect(await memo.get('user:2')).toBeUndefined()
  })

  it('shares memoization across cache.memo() calls inside runWithCacheMemoScope and isolates concurrent scopes', async () => {
    const store = createMemoryCache()
    await store.set('config', 'v1')
    const getSpy = spyOn(store, 'get')

    await Promise.all([
      runWithCacheMemoScope(async () => {
        const m1 = store.memo()
        expect(await m1.get('config')).toBe('v1')
        // Second call to store.memo() in the same request scope shares the Map
        const m2 = store.memo()
        expect(await m2.get('config')).toBe('v1')
        await m2.set('scoped-only', 'req-A')
        expect(await m1.get('scoped-only')).toBe('req-A')
      }),
      runWithCacheMemoScope(async () => {
        const m = store.memo()
        expect(await m.get('config')).toBe('v1')
        expect(await m.get('config')).toBe('v1')
      }),
    ])

    // Exactly 1 underlying get('config') per concurrent request scope = 2 total
    expect(getSpy).toHaveBeenCalledTimes(2)
  })
})

describe('failover cache driver', () => {
  it('uses primary when healthy and seamlessly falls over to secondary when primary throws', async () => {
    const primary = new StacksCache(makeFailingBackend('redis ECONNREFUSED'))
    const secondary = createMemoryCache()
    const events: Array<{ failedIndex: number, nextIndex: number, operation: string }> = []

    const failover = createFailoverCache([primary, secondary], {
      silent: true,
      onFailover: (_err, failedIndex, nextIndex, operation) => {
        events.push({ failedIndex, nextIndex, operation })
      },
    })

    expect(await failover.set('greeting', 'hello', 60)).toBe(true)
    expect(await failover.get('greeting')).toBe('hello')
    expect(await failover.has('greeting')).toBe(true)
    expect(await failover.increment('hits', 2)).toBe(2)
    expect(await failover.decrement('hits', 1)).toBe(1)
    expect(await failover.del('greeting')).toBe(1)

    // Secondary actually holds the writes
    expect(await secondary.get('hits')).toBe(1)
    expect(events.length).toBeGreaterThanOrEqual(5)
    expect(events[0]).toEqual({ failedIndex: 0, nextIndex: 1, operation: 'set' })
  })

  it('throws when all failover stores fail', async () => {
    const failover = createFailoverCache([
      makeFailingBackend('store-0 down'),
      makeFailingBackend('store-1 down'),
    ], { silent: true })

    await expect(failover.get('any')).rejects.toThrow('store-1 down')
  })

  it('wires into cacheFromConfig and createCache for driver: failover', async () => {
    const fallback = createMemoryCache()
    const configured = cacheFromConfig({
      driver: 'failover',
      drivers: {
        failover: {
          stores: [makeFailingBackend('primary offline'), fallback],
          silent: true,
        },
      },
    })
    await configured.set('k', 'v')
    expect(await configured.get('k')).toBe('v')
    expect(await fallback.get('k')).toBe('v')

    const fromFactory = createCache('failover', {
      stores: ['memory', 'lru'],
      silent: true,
    })
    await fromFactory.set('factory-k', 123)
    expect(await fromFactory.get('factory-k')).toBe(123)
  })
})

describe('sear() alias', () => {
  it('delegates to rememberForever on StacksCache, ConfiguredCache, and MemoizedCache', async () => {
    const store = createMemoryCache()
    let calls = 0
    expect(await store.sear('forever-key', () => `val-${++calls}`)).toBe('val-1')
    expect(await store.sear('forever-key', () => `val-${++calls}`)).toBe('val-1')
    expect(calls).toBe(1)
    expect(await store.getTtl('forever-key')).toBe(0)

    const memo = store.memo()
    expect(await memo.sear('forever-key', () => 'unused')).toBe('val-1')

    const facadeKey = `facade-sear-${Date.now()}`
    expect(await cache.sear(facadeKey, () => 'persisted')).toBe('persisted')
    await cache.forget(facadeKey)
  })
})

describe('flexible publication order', () => {
  for (const operation of ['cold', 'set', 'delete', 'clear'] as const) {
    it(`a late background refresh cannot undo a later ${operation}`, async () => {
      const cache = createLruCache()
      const now = Date.now()
      const clock = spyOn(Date, 'now').mockReturnValue(now)
      const refresh = Promise.withResolvers<string>()
      try {
        expect(await cache.flexible('item', [1, 2], () => 'first')).toBe('first')
        clock.mockReturnValue(now + 1500)
        expect(await cache.flexible('item', [1, 2], () => refresh.promise)).toBe('first')
        clock.mockReturnValue(now + 2500)
        if (operation === 'cold')
          expect(await cache.flexible('item', [1, 2], () => 'latest')).toBe('latest')
        else if (operation === 'set')
          await cache.set('item', 'explicit')
        else if (operation === 'delete')
          await cache.del('item')
        else
          await cache.clear()

        refresh.resolve('stale')
        await Bun.sleep(0)
        if (operation === 'cold')
          expect(await cache.flexible('item', [1, 2], () => 'miss')).toBe('latest')
        else
          expect(await cache.get('item')).toBe(operation === 'set' ? 'explicit' : undefined)
      }
      finally {
        clock.mockRestore()
        refresh.resolve('stale')
        await cache.close()
      }
    })
  }
})
