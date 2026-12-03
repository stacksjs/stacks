// Atomic add (set-if-absent) and increment on every Stacks cache driver.
//
// A suggest session or a rate window is counted once across API processes
// only if "create it if missing" and "bump it" cannot interleave: two callers
// racing on one key must see exactly one `add` succeed, and N increments must
// land as N.

import { describe, expect, setSystemTime, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCache, createLruCache, createMemoryCache, createSqliteCache } from '../src/drivers'

const dir = mkdtempSync(join(tmpdir(), 'stacks-cache-atomic-'))

const drivers = {
  memory: () => createMemoryCache(),
  lru: () => createLruCache({ maxKeys: 1000 }),
  sqlite: () => createSqliteCache({ path: join(dir, `atomic-${Math.random().toString(36).slice(2)}.sqlite`) }),
}

for (const [name, make] of Object.entries(drivers)) {
  describe(`${name}: add and increment`, () => {
    test('add stores when absent, refuses when present, and stores again after expiry', async () => {
      const cache = make()
      try {
        expect(await cache.add('session', 1, 1)).toBe(true)
        expect(await cache.add('session', 2, 1)).toBe(false)
        expect(await cache.get('session')).toBe(1)
        setSystemTime(new Date(Date.now() + 2000))
        expect(await cache.add('session', 3, 1)).toBe(true)
        expect(await cache.get('session')).toBe(3)
      }
      finally {
        setSystemTime()
        await cache.close()
      }
    })

    test('one of many racing adds wins', async () => {
      const cache = make()
      try {
        const results = await Promise.all(Array.from({ length: 50 }, (_, i) => cache.add('race', i, 60)))
        expect(results.filter(Boolean).length).toBe(1)
      }
      finally { await cache.close() }
    })

    test('increment creates, counts every call, keeps the TTL, and refuses a non-integer', async () => {
      const cache = make()
      try {
        expect(await cache.increment('hits')).toBe(1)
        await Promise.all(Array.from({ length: 49 }, () => cache.increment('hits')))
        expect(await cache.get('hits')).toBe(50)
        expect(await cache.decrement('hits', 10)).toBe(40)

        await cache.set('windowed', 5, 60)
        const ttlBefore = await cache.getTtl('windowed')
        expect(await cache.increment('windowed', 2)).toBe(7)
        expect(await cache.getTtl('windowed')).toBe(ttlBefore)

        await cache.set('label', 'not a number')
        await expect(cache.increment('label')).rejects.toThrow(/not an integer/)
      }
      finally { await cache.close() }
    })
  })
}

test('the configured cache exposes them too', async () => {
  const cache = createCache('memory')
  try {
    expect(await cache.add('k', 1)).toBe(true)
    expect(await cache.increment('k', 4)).toBe(5)
  }
  finally {
    await cache.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
