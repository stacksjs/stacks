import { afterEach, describe, expect, test } from 'bun:test'
import { CacheManager, MemoryDriver } from '@stacksjs/ts-cache'
import { StacksCache } from '../src/drivers'
import { SqliteCacheStore } from '../src/drivers/sqlite'

// stacksjs/stacks#1876 C-2 — pins the contract that a fetcher hung
// inside getOrSet doesn't strand every future caller for the same key.

function freshCache(opts: { inflightTimeoutMs?: number } = {}): StacksCache {
  const manager = new CacheManager(new MemoryDriver({ stdTTL: 0, checkPeriod: 60 }))
  return new StacksCache(manager, opts)
}

describe('StacksCache.getOrSet - inflight timeout (#1876 C-2)', () => {
  let timers: Array<ReturnType<typeof setTimeout>> = []

  afterEach(() => {
    for (const t of timers) clearTimeout(t)
    timers = []
  })

  test('publication keeps its slot until an already-started write finishes', async () => {
    let release!: () => void
    let started!: () => void
    const writing = new Promise<void>(resolve => { started = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    class DelayedStore extends SqliteCacheStore {
      override async set<T>(key: string, value: T, ttl?: number): Promise<boolean> {
        started()
        await gate
        return super.set(key, value, ttl)
      }
    }
    const cache = new StacksCache(new DelayedStore({ path: ':memory:' }), { inflightTimeoutMs: 20 })
    let calls = 0
    try {
      const first = cache.getOrSet('publishing', () => { calls++; return 'first' })
      const firstOutcome = first.then(value => ({ value }), () => ({ error: true }))
      await writing
      await new Promise(resolve => setTimeout(resolve, 40))
      const joined = cache.getOrSet('publishing', () => { calls++; return 'retry' })
      release()
      const [initial, subsequent] = await Promise.all([firstOutcome, joined])
      expect(initial).toEqual({ value: 'first' })
      expect(subsequent).toBe('first')
      expect(await cache.get('publishing')).toBe('first')
      expect(calls).toBe(1)
    }
    finally { release(); await cache.close() }
  })

  test('a timed-out fetch cannot overwrite the successful retry or emit a fetch event', async () => {
    const manager = new CacheManager(new MemoryDriver({ stdTTL: 0, checkPeriod: 60 }))
    const cache = new StacksCache(manager, { inflightTimeoutMs: 20 })
    let release!: (value: string) => void
    const heard: unknown[][] = []
    manager.on('fetch', (...args: unknown[]) => heard.push(args))
    try {
      const first = cache.getOrSet('late', () => new Promise<string>(resolve => { release = resolve }))
      await expect(first).rejects.toThrow(/timed out/)
      expect(await cache.getOrSet('late', () => 'fresh')).toBe('fresh')
      release('stale')
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(await cache.get('late')).toBe('fresh')
      expect(heard).toEqual([['late', 'fresh', undefined]])
    }
    finally { await cache.close() }
  })

  test('rejects the awaiting caller when the fetcher hangs past timeout', async () => {
    const cache = freshCache({ inflightTimeoutMs: 200 })

    const hung = cache.getOrSet('slow', () => new Promise<string>((resolve) => {
      // Resolve eventually so we don't leak — but well past the timeout.
      const t = setTimeout(() => resolve('eventually'), 5_000)
      timers.push(t)
    }))

    await expect(hung).rejects.toThrow(/timed out after 200ms/i)
  })

  test('a subsequent caller can retry after the timeout cleared the slot', async () => {
    const cache = freshCache({ inflightTimeoutMs: 150 })

    // First caller hangs and times out.
    const first = cache.getOrSet('flaky', () => new Promise<string>((resolve) => {
      const t = setTimeout(() => resolve('never-observed'), 5_000)
      timers.push(t)
    }))
    await expect(first).rejects.toThrow(/timed out/i)

    // Second caller gets a fresh in-flight slot — the stale Promise
    // was evicted when the timeout fired.
    const value = await cache.getOrSet('flaky', async () => 'fresh')
    expect(value).toBe('fresh')
  })

  test('a fast fetcher resolves normally and clears the timer', async () => {
    // Sanity check: timeout machinery shouldn't break the happy path.
    const cache = freshCache({ inflightTimeoutMs: 5_000 })

    const value = await cache.getOrSet('quick', async () => 42)
    expect(value).toBe(42)

    // A second caller hits the cache (fast path), not the inflight map.
    const again = await cache.getOrSet('quick', async () => 99)
    expect(again).toBe(42)
  })

  test('default timeout is 30s when not overridden', async () => {
    // Build with no opts — the default should be applied.
    const cache = freshCache()
    // We can't wait 30s in a test, but we can verify the fast path
    // works under the default config.
    const value = await cache.getOrSet('default-timeout', async () => 'ok')
    expect(value).toBe('ok')
  })

  test('concurrent callers share the in-flight promise (stampede prevention preserved)', async () => {
    const cache = freshCache({ inflightTimeoutMs: 5_000 })
    let invocations = 0

    const fetcher = async (): Promise<number> => {
      invocations++
      await new Promise(r => setTimeout(r, 50))
      return 1
    }

    // Fire 5 concurrent callers for the same key — only one fetcher
    // should run.
    const results = await Promise.all([
      cache.getOrSet('shared', fetcher),
      cache.getOrSet('shared', fetcher),
      cache.getOrSet('shared', fetcher),
      cache.getOrSet('shared', fetcher),
      cache.getOrSet('shared', fetcher),
    ])

    expect(results).toEqual([1, 1, 1, 1, 1])
    expect(invocations).toBe(1)
  })

  test('a caller that joined a hung fetch is released at the same deadline', async () => {
    // Joiners awaited the bare fetch, so only the first caller was timed out:
    // everyone who joined it waited on the hung fetcher for as long as it hung.
    const cache = freshCache({ inflightTimeoutMs: 150 })
    const hang = () => new Promise<string>((resolve) => {
      timers.push(setTimeout(() => resolve('late'), 5_000))
    })

    const started = Date.now()
    const first = cache.getOrSet('joined', hang)
    await new Promise(resolve => setTimeout(resolve, 50))
    const joined = cache.getOrSet('joined', hang)

    const outcomes = await Promise.allSettled([first, joined])
    expect(outcomes.map(outcome => outcome.status)).toEqual(['rejected', 'rejected'])
    expect(String((outcomes[1] as PromiseRejectedResult).reason)).toMatch(/timed out after 150ms/)
    // Both by the first caller's deadline, not the fetcher's five seconds.
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  test('a failing fetch fails its joiners with the same error, and frees the slot', async () => {
    const cache = freshCache({ inflightTimeoutMs: 5_000 })
    let calls = 0
    const failing = async (): Promise<string> => {
      calls++
      await new Promise(resolve => setTimeout(resolve, 30))
      throw new Error('upstream down')
    }

    const outcomes = await Promise.allSettled([cache.getOrSet('failing', failing), cache.getOrSet('failing', failing)])
    expect(outcomes.map(outcome => outcome.status)).toEqual(['rejected', 'rejected'])
    expect(calls).toBe(1)

    expect(await cache.getOrSet('failing', async () => 'recovered')).toBe('recovered')
  })
})

describe('cache fill publication order', () => {
  for (const operation of ['set', 'mset', 'del', 'flush', 'clear'] as const) {
    test(`a slow fill cannot undo a later ${operation}`, async () => {
      const cache = freshCache()
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<string>()
      const loading = cache.getOrSet('item', () => {
        entered.resolve()
        return release.promise
      })
      await entered.promise
      if (operation === 'set')
        await cache.set('item', 'new')
      else if (operation === 'mset')
        await cache.mset([{ key: 'item', value: 'new' }])
      else if (operation === 'del')
        await cache.del('item')
      else
        await cache[operation]()

      release.resolve('old')
      expect(await loading).toBe('old')
      expect(await cache.get('item')).toBe(operation === 'set' || operation === 'mset' ? 'new' : undefined)
      await cache.close()
    })
  }

  test('a caller after deletion starts a new fill while the old one is still pending', async () => {
    const cache = freshCache()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<string>()
    const loading = cache.rememberForever('item', () => {
      entered.resolve()
      return release.promise
    })
    await entered.promise
    await cache.forget('item')
    const replacement = cache.rememberForever('item', () => 'new')
    release.resolve('old')
    expect(await loading).toBe('old')
    expect(await replacement).toBe('new')
    expect(await cache.get('item')).toBe('new')
    await cache.close()
  })

  test('a write in the same turn as the initial lookup supersedes its result', async () => {
    const cache = freshCache()
    const loading = cache.getOrSet('item', () => 'old')
    await cache.setForever('item', 'new')
    await loading
    expect(await cache.get('item')).toBe('new')
    await cache.close()
  })
})

test('an explicit write follows a fill that already reached the backend', async () => {
  const writing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  class DelayedStore extends SqliteCacheStore {
    override async set<T>(key: string, value: T, ttl?: number): Promise<boolean> {
      if (value === 'old') {
        writing.resolve()
        await release.promise
      }
      return super.set(key, value, ttl)
    }
  }
  const cache = new StacksCache(new DelayedStore({ path: ':memory:' }))
  try {
    const first = cache.getOrSet('item', () => 'old')
    await writing.promise
    const explicit = cache.set('item', 'new')
    release.resolve()
    await Promise.all([first, explicit])
    expect(await cache.get('item')).toBe('new')
  }
  finally {
    release.resolve()
    await cache.close()
  }
})
