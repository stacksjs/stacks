import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cache,
  createFailoverCache,
  createLruCache,
  createMemoryCache,
  createSqliteCache,
  LOCK_KEY_PREFIX,
  LockTimeoutException,
} from '../src'

const tempDirs: string[] = []

function makeSqlitePath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-cache-lock-'))
  tempDirs.push(dir)
  return join(dir, 'cache.sqlite')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

const drivers = [
  { name: 'memory', create: () => createMemoryCache() },
  { name: 'lru', create: () => createLruCache({ maxKeys: 100 }) },
  { name: 'sqlite', create: () => createSqliteCache({ path: makeSqlitePath() }) },
  { name: 'failover', create: () => createFailoverCache([createMemoryCache(), createLruCache({ maxKeys: 50 })], { silent: true }) },
]

for (const { name, create } of drivers) {
  describe(`${name}: atomic locks`, () => {
    it('renews only a lock it still holds', async () => {
      const store = create()
      const held = store.lock('renew', 1)
      expect(await held.acquire()).toBe(true)
      expect(await store.lock('renew', 1).refresh(30)).toBe(false)

      expect(await held.refresh(30)).toBe(true)
      await Bun.sleep(1100)
      expect(await held.isOwnedByCurrentProcess()).toBe(true)

      await held.release()
      expect(await held.refresh()).toBe(false)
      expect(await store.lock('renew', 1).acquire()).toBe(true)
    })

    it('acquires, prevents double acquisition, checks owner, and releases safely', async () => {
      const store = create()
      const lockA = store.lock('deploy', 30)
      const lockB = store.lock('deploy', 30)

      expect(await lockA.acquire()).toBe(true)
      expect(await lockB.acquire()).toBe(false)

      expect(await lockA.isOwnedByCurrentProcess()).toBe(true)
      expect(await lockB.isOwnedByCurrentProcess()).toBe(false)
      expect(await lockA.getCurrentOwner()).toBe(lockA.owner())

      // Stored under the reserved lock prefix, not colliding with normal key 'deploy'
      await store.set('deploy', 'normal-value')
      expect(await store.get('deploy')).toBe('normal-value')
      expect(await store.get(`${LOCK_KEY_PREFIX}deploy`)).toBe(lockA.owner())

      // Non-owner cannot release
      expect(await lockB.release()).toBe(false)
      expect(await lockA.isOwnedByCurrentProcess()).toBe(true)

      // Owner releases
      expect(await lockA.release()).toBe(true)
      expect(await lockA.isOwnedByCurrentProcess()).toBe(false)

      // Now lockB can acquire
      expect(await lockB.acquire()).toBe(true)
      await lockB.forceRelease()
      expect(await lockB.isOwnedByCurrentProcess()).toBe(false)
      await store.close()
    })

    it('get(callback) acquires, runs callback, and releases even on throw', async () => {
      const store = create()
      const lock = store.lock('job-1', 30)

      const result = await lock.get(async () => {
        expect(await lock.isOwnedByCurrentProcess()).toBe(true)
        // Contending lock cannot acquire while callback is running
        expect(await store.lock('job-1', 30).get(() => 'should-not-run')).toBe(false)
        return 'done'
      })
      expect(result).toBe('done')
      expect(await lock.isOwnedByCurrentProcess()).toBe(false)

      // Throwing callback still releases
      await expect(
        lock.get(async () => {
          throw new Error('boom')
        }),
      ).rejects.toThrow('boom')
      expect(await lock.isOwnedByCurrentProcess()).toBe(false)

      // Subsequent acquisition succeeds
      expect(await store.lock('job-1', 30).get()).toBe(true)
      await store.close()
    })

    it('block(seconds) waits until released and throws LockTimeoutException on timeout', async () => {
      const store = create()
      const holder = store.lock('resource', 30)
      expect(await holder.acquire()).toBe(true)

      // Release holder after 60ms
      setTimeout(() => {
        void holder.release()
      }, 60)

      const waiter = store.lock('resource', 30).betweenBlockedAttemptsSleepFor(10)
      const val = await waiter.block(2, async () => {
        expect(await waiter.isOwnedByCurrentProcess()).toBe(true)
        return 42
      })
      expect(val).toBe(42)
      expect(await waiter.isOwnedByCurrentProcess()).toBe(false)

      // Timeout case
      const stuckHolder = store.lock('stuck', 30)
      expect(await stuckHolder.acquire()).toBe(true)

      const timedOut = store.lock('stuck', 30).betweenBlockedAttemptsSleepFor(10)
      let caught: unknown
      try {
        await timedOut.block(0.08)
      }
      catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(LockTimeoutException)
      expect((caught as LockTimeoutException).lockName).toBe('stuck')

      await stuckHolder.release()
      await store.close()
    })

    it('restoreLock() transfers release ownership across instances', async () => {
      const store = create()
      const original = store.lock('transferable', 30)
      expect(await original.acquire()).toBe(true)
      const token = original.owner()

      const wrongRestored = store.restoreLock('transferable', 'wrong-owner')
      expect(await wrongRestored.isOwnedByCurrentProcess()).toBe(false)
      expect(await wrongRestored.release()).toBe(false)

      const restored = store.restoreLock('transferable', token)
      expect(await restored.isOwnedByCurrentProcess()).toBe(true)
      expect(await restored.release()).toBe(true)
      expect(await original.isOwnedByCurrentProcess()).toBe(false)
      await store.close()
    })

    it('only one of many racing acquires wins', async () => {
      const store = create()
      const attempts = Array.from({ length: 12 }, () => store.lock('race', 30).acquire())
      const results = await Promise.all(attempts)
      expect(results.filter(Boolean).length).toBe(1)
      await store.close()
    })
  })
}

describe('cache facade atomic locks', () => {
  it('exposes lock() and restoreLock() directly on the cache facade', async () => {
    const lock = cache.lock('facade-lock-test', 30)
    expect(await lock.acquire()).toBe(true)
    const restored = cache.restoreLock('facade-lock-test', lock.owner())
    expect(await restored.isOwnedByCurrentProcess()).toBe(true)
    expect(await restored.release()).toBe(true)
  })
})
