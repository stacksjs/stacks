import { afterEach, describe, expect, test } from 'bun:test'
import {
  CacheAtomicLock,
  cacheKey,
  createLruCache,
  createMemoizedCache,
  createMemoryCache,
  createSqliteCache,
  LockTimeoutException,
  onCacheOperation,
} from '../src'
import type { CacheOperation } from '../src'

describe('@stacksjs/cache hardening edge cases', () => {
  const closables: Array<{ close: () => Promise<void> }> = []

  afterEach(async () => {
    while (closables.length > 0) {
      await closables.pop()!.close()
    }
  })

  test('caching falsy values (null, false, 0, "") never causes cache misses across LRU, SQLite, Memory, and Memo', async () => {
    const lru = createLruCache({ maxKeys: 50 })
    const sqlite = createSqliteCache({ path: ':memory:', prefix: 'falsy' })
    const mem = createMemoryCache({ prefix: 'falsy-mem' })
    closables.push(lru, sqlite, mem)

    for (const store of [lru, sqlite, mem, createMemoizedCache(sqlite)]) {
      await store.set('v-null', null, 60)
      await store.set('v-false', false, 60)
      await store.set('v-zero', 0, 60)
      await store.set('v-empty', '', 60)

      expect(await store.get('v-null')).toBeNull()
      expect(await store.get('v-false')).toBe(false)
      expect(await store.get('v-zero')).toBe(0)
      expect(await store.get('v-empty')).toBe('')

      expect(await store.has('v-null')).toBe(true)
      expect(await store.has('v-false')).toBe(true)
      expect(await store.has('v-zero')).toBe(true)
      expect(await store.has('v-empty')).toBe(true)

      // remember / getOrSet must NOT re-invoke fetcher for cached falsy values
      let fetcherCalls = 0
      const bump = () => { fetcherCalls++; return 'unexpected' }
      expect(await store.getOrSet('v-null', bump, 60)).toBeNull()
      expect(await store.getOrSet('v-false', bump, 60)).toBe(false)
      expect(await store.getOrSet('v-zero', bump, 60)).toBe(0)
      expect(await store.getOrSet('v-empty', bump, 60)).toBe('')
      expect(fetcherCalls).toBe(0)

      const multi = await store.mget(['v-null', 'v-false', 'v-zero', 'v-empty', 'v-missing'])
      expect(multi).toEqual({
        'v-null': null,
        'v-false': false,
        'v-zero': 0,
        'v-empty': '',
      })
    }
  })

  test('mget with __proto__ key preserves own property without prototype pollution on LRU, SQLite, and Memo', async () => {
    const lru = createLruCache({ maxKeys: 20 })
    const sqlite = createSqliteCache({ path: ':memory:' })
    closables.push(lru, sqlite)

    for (const store of [lru, sqlite, createMemoizedCache(lru)]) {
      await store.set('__proto__', { safe: true }, 60)
      const res = await store.mget<{ safe: boolean }>(['__proto__'])
      expect(Object.prototype.hasOwnProperty.call(res, '__proto__')).toBe(true)
      expect(Object.keys(res)).toContain('__proto__')
      expect(Object.getPrototypeOf(res)).toBe(Object.prototype)
      expect((res as Record<string, { safe: boolean }>)['__proto__']).toEqual({ safe: true })
    }
  })

  test('huge finite TTL overflow is rejected on both LRU and SQLite drivers', async () => {
    const lru = createLruCache({ maxKeys: 10 })
    const sqlite = createSqliteCache({ path: ':memory:' })
    closables.push(lru, sqlite)

    for (const store of [lru, sqlite]) {
      await expect(store.set('overflow1', 'v', 1e308)).rejects.toThrow(RangeError)
      await expect(store.set('overflow2', 'v', Number.MAX_SAFE_INTEGER)).rejects.toThrow(RangeError)
      await expect(store.ttl('overflow1', 1e308)).rejects.toThrow(RangeError)
    }
  })

  test('SqliteCacheStore handles undefined values, prefix isolation, large chunked del (>500), and expired add() reclaim', async () => {
    const storeA = createSqliteCache({ path: ':memory:', prefix: 'App' })
    closables.push(storeA)

    // add(key, undefined) safely returns false instead of throwing SQLite NOT NULL error
    expect(await storeA.add('undef-key', undefined, 60)).toBe(false)
    expect(await storeA.has('undef-key')).toBe(false)

    // set(key, undefined) deletes existing key
    await storeA.set('temp', 'val', 60)
    expect(await storeA.has('temp')).toBe(true)
    await storeA.set('temp', undefined)
    expect(await storeA.has('temp')).toBe(false)

    // Chunked delete exceeding 500 SQLite bind variables
    const manyKeys: string[] = []
    const entries: Array<{ key: string, value: number }> = []
    for (let i = 0; i < 620; i++) {
      const k = `bulk:${i}`
      manyKeys.push(k)
      entries.push({ key: k, value: i })
    }
    await storeA.mset(entries)
    expect((await storeA.keys('bulk:*')).length).toBe(620)
    expect(await storeA.del(manyKeys)).toBe(620)
    expect(await storeA.keys('bulk:*')).toEqual([])

    // Expired entry can be atomically reclaimed by add()
    expect(await storeA.add('ephemeral', 'first', 0.04)).toBe(true)
    expect(await storeA.add('ephemeral', 'blocked', 60)).toBe(false)
    await Bun.sleep(60)
    expect(await storeA.add('ephemeral', 'second', 60)).toBe(true)
    expect(await storeA.get<string>('ephemeral')).toBe('second')

    // Atomic take() pops value once
    expect(await storeA.take<string>('ephemeral')).toBe('second')
    expect(await storeA.take<string>('ephemeral')).toBeUndefined()
  })

  test('CacheAtomicLock enforces ownership, expiry takeover, restoreLock, forceRelease, block(), and callback finally cleanup', async () => {
    const store = createLruCache({ maxKeys: 50 })
    closables.push(store)

    // Validation errors
    expect(() => new CacheAtomicLock(store, '', 10)).toThrow(/non-empty/)
    expect(() => new CacheAtomicLock(store, 'k', -1)).toThrow(RangeError)
    expect(() => new CacheAtomicLock(store, 'k', Number.NaN)).toThrow(RangeError)
    expect(() => new CacheAtomicLock(store, 'k', Number.POSITIVE_INFINITY)).toThrow(RangeError)
    expect(() => store.lock('k', 10).betweenBlockedAttemptsSleepFor(0)).toThrow(RangeError)

    // Acquire with short TTL, wait for expiry, second owner takes over -> first owner's release MUST fail
    const lock1 = store.lock('resource:1', 0.04, 'owner-1')
    const lock2 = store.lock('resource:1', 10, 'owner-2')
    expect(await lock1.acquire()).toBe(true)
    expect(await lock1.isOwnedByCurrentProcess()).toBe(true)
    expect(await lock2.acquire()).toBe(false)

    await Bun.sleep(60)
    expect(await lock2.acquire()).toBe(true)
    expect(await lock1.release()).toBe(false)
    expect(await lock2.getCurrentOwner()).toBe('owner-2')

    // restoreLock with wrong owner refuses release; right owner releases
    expect(await store.restoreLock('resource:1', 'wrong-owner').release()).toBe(false)
    expect(await store.restoreLock('resource:1', 'owner-2').release()).toBe(true)
    expect(await lock2.getCurrentOwner()).toBeUndefined()

    // get(callback) releases lock even when callback throws
    const lockErr = store.lock('resource:err', 10)
    await expect(lockErr.get(async () => {
      throw new Error('work-failed')
    })).rejects.toThrow('work-failed')
    expect(await store.lock('resource:err', 10).acquire()).toBe(true)

    // block(0) times out immediately; block(0.5) succeeds once lock is released
    const blockedLock = store.lock('resource:err', 10).betweenBlockedAttemptsSleepFor(10)
    await expect(blockedLock.block(0)).rejects.toThrow(LockTimeoutException)

    setTimeout(() => { void store.lock('resource:err', 10).forceRelease() }, 35)
    const blockResult = await blockedLock.block(0.5, () => 'acquired-after-wait')
    expect(blockResult).toBe('acquired-after-wait')
    expect(await blockedLock.getCurrentOwner()).toBeUndefined()
  })

  test('cacheKey is order-independent, collision-free across types/delimiters, and rejects invalid parts', () => {
    expect(cacheKey('users', { b: 2, a: '1' })).toBe(cacheKey('users', { a: '1', b: 2 }))
    expect(cacheKey('ns', { v: null })).not.toBe(cacheKey('ns', { v: undefined }))
    expect(cacheKey('ns', { v: undefined })).not.toBe(cacheKey('ns', { v: 'undefined' }))
    expect(cacheKey('ns', { v: null })).not.toBe(cacheKey('ns', { v: 'null' }))
    expect(cacheKey('ns', { v: 1 })).not.toBe(cacheKey('ns', { v: '1' }))
    expect(cacheKey('a:b', { c: 'd' })).not.toBe(cacheKey('a', { 'b:c': 'd' }))

    expect(() => cacheKey('ns', { n: Number.NaN })).toThrow(RangeError)
    expect(() => cacheKey('ns', { n: Number.POSITIVE_INFINITY })).toThrow(RangeError)
    expect(() => cacheKey('ns', { o: {} as never })).toThrow(TypeError)
  })

  test('clone isolation prevents external mutation and onCacheOperation observes write/hit/miss/forget until unsubscribed', async () => {
    const store = createLruCache({ maxKeys: 20, useClones: true })
    closables.push(store)

    const ops: CacheOperation[] = []
    const unsub = onCacheOperation(op => ops.push(op))
    try {
      const input = { nested: [1, 2] }
      await store.set('doc', input, 60)
      input.nested.push(3)

      const fetched = await store.get<{ nested: number[] }>('doc')
      expect(fetched).toEqual({ nested: [1, 2] })
      fetched!.nested.push(99)
      expect(await store.get<{ nested: number[] }>('doc')).toEqual({ nested: [1, 2] })

      expect(await store.get('missing-doc')).toBeUndefined()
      await store.del('doc')
    }
    finally {
      unsub()
    }

    expect(ops.map(o => `${o.type}:${o.key}`)).toEqual([
      'write:doc',
      'hit:doc',
      'hit:doc',
      'miss:missing-doc',
      'forget:doc',
    ])

    // No further events after unsubscribe
    const countAfterUnsub = ops.length
    await store.set('after', 1)
    expect(ops.length).toBe(countAfterUnsub)
  })
})
