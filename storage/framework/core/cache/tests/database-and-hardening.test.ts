import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import {
  CacheAtomicLock,
  cacheFromConfig,
  createCache,
  createDatabaseCache,
  createLruCache,
  createMemoryCache,
  createSqliteCache,
  DatabaseCacheStore,
  SingleStoreCacheStore,
} from '../src'
import type { DatabaseCacheClient } from '../src'

function sqliteBackedClient(sqlite: Database): DatabaseCacheClient {
  return {
    async unsafe(sql: string, params: unknown[] = []) {
      if (/^\s*SELECT/i.test(sql) || /\bRETURNING\b/i.test(sql))
        return sqlite.query(sql).all(...(params as any[]))
      const res = sqlite.query(sql).run(...(params as any[]))
      return { changes: res.changes }
    },
    async transaction<T>(fn: (trx: DatabaseCacheClient) => Promise<T>): Promise<T> {
      sqlite.run('BEGIN IMMEDIATE')
      try {
        const out = await fn(this)
        sqlite.run('COMMIT')
        return out
      }
      catch (err) {
        sqlite.run('ROLLBACK')
        throw err
      }
    },
  }
}

describe('DatabaseCacheStore (SQL database cache driver)', () => {
  test('supports CRUD, TTL, atomic add, increment/decrement, compareAndDelete, pruneExpired, and tags', async () => {
    const sqlite = new Database(':memory:')
    const db = sqliteBackedClient(sqlite)
    const cache = createDatabaseCache({ db, dialect: 'sqlite', prefix: 'app', table: 'app_cache' })

    expect(await cache.set('greeting', { hello: 'world' }, 60)).toBe(true)
    expect(await cache.get<{ hello: string }>('greeting')).toEqual({ hello: 'world' })
    expect(await cache.has('greeting')).toBe(true)

    // Atomic add
    expect(await cache.add('lock-key', 'owner-1', 60)).toBe(true)
    expect(await cache.add('lock-key', 'owner-2', 60)).toBe(false)

    // Atomic compareAndDelete via lock
    const lock1 = cache.lock('job-1', 60, 'owner-a')
    expect(await lock1.acquire()).toBe(true)
    const wrongOwnerLock = cache.restoreLock('job-1', 'owner-b')
    expect(await wrongOwnerLock.release()).toBe(false)
    expect(await lock1.release()).toBe(true)
    expect(await lock1.release()).toBe(false)

    // Atomic increment / decrement
    expect(await cache.increment('counter')).toBe(1)
    expect(await cache.increment('counter', 4)).toBe(5)
    expect(await cache.decrement('counter', 2)).toBe(3)

    // Expired rows pruned cleanly
    await cache.set('ephemeral', 'soon', 0.01)
    await Bun.sleep(25)
    expect(await cache.pruneExpired()).toBeGreaterThanOrEqual(1)
    expect(await cache.get('ephemeral')).toBeUndefined()

    // Tags compatibility
    await cache.tags(['users', 'team:1']).put('user:1', { id: 1 }, 60)
    await cache.tags(['users']).put('user:2', { id: 2 }, 60)
    await cache.set('unrelated', 'keep', 60)
    expect(await cache.tags(['team:1']).flush()).toBe(1)
    expect(await cache.get('user:1')).toBeUndefined()
    expect(await cache.get('user:2')).toEqual({ id: 2 })
    expect(await cache.get('unrelated')).toBe('keep')

    // set(k, undefined) deletes
    await cache.set('unrelated', undefined)
    expect(await cache.has('unrelated')).toBe(false)

    sqlite.close()
  })

  test('generates Postgres ($1) and MySQL (ON DUPLICATE KEY) dialect-specific SQL', async () => {
    const pgSql: string[] = []
    const pgStore = new DatabaseCacheStore({
      dialect: 'postgres',
      table: 'pg_cache',
      db: {
        async unsafe(sql) {
          pgSql.push(sql)
          return { count: 1 }
        },
      },
    })
    await pgStore.set('k', 'v', 30)
    await pgStore.add('k2', 'v2', 30)
    await pgStore.compareAndExpire('k2', 'v2', 30)
    expect(pgSql.at(-1)).toContain('UPDATE "pg_cache" SET expires_at = $1 WHERE cache_key = $2 AND value = $3')
    await pgStore.compareAndDelete('k2', 'v2')
    expect(pgSql.some(q => q.includes('$1') && q.includes('ON CONFLICT(cache_key)'))).toBe(true)
    expect(pgSql.some(q => q.includes('DELETE FROM "pg_cache" WHERE cache_key = $1 AND value = $2'))).toBe(true)

    const mysqlSql: string[] = []
    const mysqlStore = new DatabaseCacheStore({
      dialect: 'mysql',
      table: 'my_cache',
      db: {
        async unsafe(sql) {
          mysqlSql.push(sql)
          return { affectedRows: 1 }
        },
      },
    })
    await mysqlStore.set('k', 'v', 30)
    await mysqlStore.add('k2', 'v2', 30)
    await mysqlStore.compareAndDelete('k2', 'v2')
    expect(mysqlSql.some(q => q.includes('ON DUPLICATE KEY UPDATE'))).toBe(true)
    expect(mysqlSql.some(q => q.includes('INSERT IGNORE INTO `my_cache`'))).toBe(true)
    expect(mysqlSql.some(q => q.includes('DELETE FROM `my_cache` WHERE cache_key = ? AND value = ?'))).toBe(true)
  })

  test('MySQL keys are case-sensitive: a binary-collated column, and BINARY prefix matches', async () => {
    const sql: string[] = []
    const store = new DatabaseCacheStore({
      dialect: 'mysql',
      table: 'my_cache',
      prefix: 'App',
      db: {
        async unsafe(query) {
          sql.push(query)
          return []
        },
      },
    })
    await store.keys('User*')
    await store.flush()
    expect(sql.some(q => q.includes('COLLATE utf8mb4_bin'))).toBe(true)
    expect(sql.some(q => q.includes('BINARY COALESCE(long_key, cache_key) LIKE'))).toBe(true)
    expect(sql.some(q => q.startsWith('DELETE FROM `my_cache` WHERE BINARY cache_key LIKE'))).toBe(true)
  })
})

describe('cacheFromConfig strict driver validation & flexible([0, 0])', () => {
  test('cacheFromConfig throws clear error on unrecognized driver names', () => {
    expect(() => cacheFromConfig({ driver: 'memcached' as any })).toThrow(/Unsupported cache driver/)
    expect(() => createCache('unknown-driver' as any)).toThrow(/Unsupported cache driver/)
  })

  test('flexible([0, 0]) does not cache infinitely and recomputes on each call', async () => {
    const cache = createMemoryCache()
    let calls = 0
    const first = await cache.flexible('zero-ttl', [0, 0], () => ++calls)
    const second = await cache.flexible('zero-ttl', [0, 0], () => ++calls)
    expect(first).toBe(1)
    expect(second).toBe(2)
    expect(await cache.has('zero-ttl')).toBe(false)
  })
})

describe('SQLite prune() & compareAndDelete(), SingleStore atomic take/compareAndDelete, LRU ReDoS & undefined, Redis Lua prefix', () => {
  test('SQLite prune() deletes expired rows and atomic lock uses compareAndDelete()', async () => {
    const cache = createSqliteCache({ path: ':memory:', prefix: 'ns' })
    await cache.set('short', 'bye', 0.01)
    await cache.set('long', 'stay', 60)
    await Bun.sleep(25)

    expect(await cache.prune()).toBe(1)
    expect(await cache.get('short')).toBeUndefined()
    expect(await cache.get('long')).toBe('stay')

    const lock = cache.lock('crit', 60, 'holder-1')
    expect(await lock.acquire()).toBe(true)
    expect(await cache.compareAndDelete!('__stacks_lock__:crit', 'wrong-holder')).toBe(false)
    expect(await lock.release()).toBe(true)
    await cache.close()
  })

  test('SingleStore compareAndDelete() and atomic take() prevent double-take and clobbering', async () => {
    const sqlite = new Database(':memory:')
    sqlite.run('CREATE TABLE cache (cache_key TEXT PRIMARY KEY, value TEXT, expires_at INTEGER)')
    const store = new SingleStoreCacheStore({ database: 'test', table: 'cache' })
    ;(store as any).ready = Promise.resolve()
    ;(store as any).sql = {
      async unsafe(query: string, params: unknown[] = []) {
        if (/^\s*SELECT/i.test(query))
          return sqlite.query(query).all(...(params as any[]))
        return { affectedRows: sqlite.query(query).run(...(params as any[])).changes }
      },
    }

    sqlite.query('INSERT INTO cache VALUES (?, ?, NULL)').run('k1', JSON.stringify('owner-1'))
    expect(await store.compareAndExpire('k1', 'owner-2', 30)).toBe(false)
    expect(await store.compareAndExpire('k1', 'owner-1', 30)).toBe(true)
    expect((sqlite.query('SELECT expires_at FROM cache').get() as { expires_at: number }).expires_at).toBeGreaterThan(Date.now() + 25_000)
    expect(await store.compareAndDelete('k1', 'owner-2')).toBe(false)
    expect(await store.compareAndDelete('k1', 'owner-1')).toBe(true)

    sqlite.query('INSERT INTO cache VALUES (?, ?, NULL)').run('t1', JSON.stringify('payload'))
    expect(await store.take('t1')).toBe('payload')
    expect(await store.take('t1')).toBeUndefined()
    sqlite.close()
  })

  test('LRU keys() glob matcher is ReDoS-free and set(k, undefined) deletes key', async () => {
    const cache = createLruCache({ maxKeys: 100 })
    const longKey = 'a'.repeat(3000)
    await cache.set(longKey, 1)
    await cache.set('keep', 'val')

    const start = performance.now()
    const matched = await cache.keys(`${'*a'.repeat(25)}*b`)
    expect(matched).toEqual([])
    expect(performance.now() - start).toBeLessThan(200)

    await cache.set('keep', undefined)
    expect(await cache.has('keep')).toBe(false)
  })

  test('tryRedisLuaRelease normalizes prefix (including options.prefix and trailing colon)', async () => {
    const evalCalls: Array<{ key: string, owner: string }> = []
    const fakeStore = {
      add: async () => true,
      get: async () => undefined,
      del: async () => 0,
      cacheManager: {
        getDriver: () => ({
          options: { prefix: 'myapp::' },
          client: {
            eval: async (_script: string, _numKeys: number, key: string, owner: string) => {
              evalCalls.push({ key, owner })
              return 1
            },
          },
        }),
      },
    }

    const lock = new CacheAtomicLock(fakeStore, 'worker', 30, 'tok-123')
    expect(await lock.release()).toBe(true)
    expect(evalCalls).toEqual([
      { key: 'myapp:__stacks_lock__:worker', owner: JSON.stringify('tok-123') },
    ])
  })
})
