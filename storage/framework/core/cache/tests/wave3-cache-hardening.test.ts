import { describe, expect, it } from 'bun:test'
import { createLruCache, FailoverCacheStore, MemoizedCache, SingleStoreCacheStore, StacksCache } from '../src'

describe('Wave 3 cache hardening', () => {
  it('FailoverCacheStore delegates Redis lock release to atomic Lua script (#83)', async () => {
    const evalCalls: Array<{ script: string, numKeys: number, args: string[] }> = []
    const fakeRedisStore = {
      driver: {
        prefix: 'app',
        client: {
          eval: async (script: string, numKeys: number, ...args: string[]) => {
            evalCalls.push({ script, numKeys, args })
            return 1
          },
        },
      },
      get: async () => { throw new Error('must not use non-atomic get() when Lua is available') },
      del: async () => { throw new Error('must not use non-atomic del() when Lua is available') },
      set: async () => true,
      add: async () => true,
      mget: async () => ({}),
      mset: async () => true,
      has: async () => false,
      flush: async () => {},
      keys: async () => [],
      getTtl: async () => 0,
      ttl: async () => true,
      take: async () => undefined,
      increment: async () => 1,
      decrement: async () => 0,
      getStats: async () => ({ hits: 0, misses: 0, keys: 0, ksize: 0, vsize: 0 }),
      close: async () => {},
    }

    const failover = new FailoverCacheStore([fakeRedisStore as any])
    const released = await failover.compareAndDelete('__stacks_lock__:orders', 'owner-1')
    expect(released).toBe(true)
    expect(evalCalls).toHaveLength(1)
    expect(evalCalls[0]!.args).toEqual(['app:__stacks_lock__:orders', JSON.stringify('owner-1')])
  })

  it('TaggedCache uses Redis SCAN instead of blocking KEYS * when backed by Redis (#115)', async () => {
    const sentCommands: Array<{ cmd: string, args: string[] }> = []
    const store = new Map<string, unknown>()
    const fakeManager = {
      driver: {
        prefix: 'app',
        client: {
          send: async (cmd: string, args: string[]) => {
            sentCommands.push({ cmd, args })
            if (cmd === 'SCAN') {
              const matching = [...store.keys()].filter(k => k.includes('__stacks_tag__:')).map(k => `app:${k}`)
              return ['0', matching]
            }
            return null
          },
        },
      },
      get: async <T>(k: string) => store.get(k) as T | undefined,
      set: async (k: string, v: unknown) => { store.set(k, v); return true },
      del: async (keys: string | string[]) => {
        const list = Array.isArray(keys) ? keys : [keys]
        let removed = 0
        for (const k of list) {
          if (store.delete(k)) removed++
        }
        return removed
      },
      keys: async () => { throw new Error('must not call blocking KEYS * when SCAN is available') },
      getTtl: async () => 0,
      ttl: async () => true,
      add: async () => true,
      mget: async () => ({}),
      mset: async () => true,
      has: async (k: string) => store.has(k),
      flush: async () => { store.clear() },
      take: async () => undefined,
      increment: async () => 1,
      decrement: async () => 0,
      getStats: async () => ({ hits: 0, misses: 0, keys: store.size, ksize: 0, vsize: 0 }),
      close: async () => {},
    }

    const cache = new StacksCache(fakeManager as any)
    await cache.tags(['posts']).put('post:1', { title: 'Hello' }, 60)
    const deleted = await cache.tags(['posts']).flush()
    expect(deleted).toBe(1)
    expect(sentCommands.some(c => c.cmd === 'SCAN')).toBe(true)
    expect(store.has('post:1')).toBe(false)
  })

  it('MemoizedCache mirrors underlying TTLs and bounds entry growth (#116)', async () => {
    const base = createLruCache({ maxKeys: 100 })
    await base.set('ephemeral', 'v1', 0.05)

    const memo = new MemoizedCache(base, undefined, 3)
    expect(await memo.get('ephemeral')).toBe('v1')
    await Bun.sleep(70)
    expect(await memo.get('ephemeral')).toBeUndefined()

    // Entry cap holds at maxEntries = 3
    for (let i = 0; i < 6; i++) {
      await memo.set(`k${i}`, i)
    }
    expect(memo.memoSize).toBeLessThanOrEqual(3)
  })

  it('SingleStoreCacheStore deletes on undefined set() and does not fabricate del() counts (#116)', async () => {
    const queries: Array<{ sql: string, params: unknown[] }> = []
    const store = new SingleStoreCacheStore({ database: 'test_db', table: 'cache' })
    const internals = store as unknown as {
      ready: boolean
      sql: { unsafe: (q: string, params?: unknown[]) => Promise<unknown> }
    }
    internals.ready = true
    internals.sql = {
      unsafe: async (q: string, params: unknown[] = []) => {
        queries.push({ sql: q, params })
        return [] // Array result with no affectedRows/count/changes
      },
    }

    await store.set('k1', undefined)
    expect(queries[0]!.sql).toContain('DELETE FROM')

    const deleted = await store.del(['missing-a', 'missing-b'])
    expect(deleted).toBe(0)
  })
})
