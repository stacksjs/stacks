import { expect, test } from 'bun:test'
import { createLruCache, createMemoryCache, StacksCache } from '../src/drivers'
import { SqliteCacheStore } from '../src/drivers/sqlite'

test('a remember hit cannot expire the tag index before a forever value', async () => {
  const store = new SqliteCacheStore({ path: ':memory:' })
  const cache = new StacksCache(store)
  const realNow = Date.now
  const now = realNow()
  try {
    Date.now = () => now
    await cache.tags(['items']).setForever('item', 'value')
    expect(await cache.tags(['items']).remember('item', 1, () => 'unused')).toBe('value')
    Date.now = () => now + 2000
    expect(await cache.tags(['items']).flush()).toBe(1)
    expect(await cache.get('item')).toBeUndefined()
  }
  finally {
    Date.now = realNow
    await cache.close()
  }
})

test('a shorter remember TTL cannot orphan an existing finite-lived value', async () => {
  const store = new SqliteCacheStore({ path: ':memory:' })
  const cache = new StacksCache(store)
  const realNow = Date.now
  const now = realNow()
  try {
    Date.now = () => now
    await cache.set('item', 'value', 60)
    await cache.tags(['items']).remember('item', 1, () => 'unused')
    Date.now = () => now + 2000
    expect(await cache.tags(['items']).flush()).toBe(1)
    expect(await cache.get('item')).toBeUndefined()
  }
  finally {
    Date.now = realNow
    await cache.close()
  }
})

test('LRU pressure cannot evict a tag independently of its entry', async () => {
  const cache = createLruCache({ maxKeys: 2, prefix: 'shop' })
  const products = cache.tags(['products'])
  await products.set('featured', 1)
  expect(await cache.get('featured')).toBe(1)
  await cache.set('other', 2)
  expect(await cache.has('featured')).toBe(true)
  expect(await products.flush()).toBe(1)
  expect(await cache.has('featured')).toBe(false)
  expect(await cache.get('other')).toBe(2)
})

for (const backend of ['lru', 'memory', 'sqlite'] as const) {
  test(`${backend} drops sibling tags when a flushed key is reused`, async () => {
    const cache = backend === 'sqlite'
      ? new StacksCache(new SqliteCacheStore({ path: ':memory:' }))
      : backend === 'memory' ? createMemoryCache() : createLruCache({ maxKeys: 1 })
    try {
      await cache.tags(['red', 'blue']).setForever('item', 1)
      expect(await cache.tags(['red']).flush()).toBe(1)
      await cache.tags(['green']).setForever('item', 2)
      expect(await cache.tags(['blue']).flush()).toBe(0)
      expect(await cache.get('item')).toBe(2)
      expect(await cache.tags(['green']).flush()).toBe(1)
      expect(await cache.keys()).toEqual([])
    }
    finally {
      await cache.close()
    }
  })
}

test('remember hits add tags and a new tagged write replaces them', async () => {
  const cache = createMemoryCache()
  try {
    await cache.tags(['red']).set('item', 1)
    await Promise.all(['blue', 'yellow'].map(tag => cache.tags([tag]).rememberForever('item', () => 2)))
    expect(await cache.tags(['blue']).flush()).toBe(1)
    expect(await cache.keys()).toEqual([])
    await cache.tags(['green']).setForever('item', 3)
    await cache.tags(['red']).setForever('item', 4)
    expect(await cache.tags(['green']).flush()).toBe(0)
    expect(await cache.get('item')).toBe(4)
  }
  finally {
    await cache.close()
  }
})

test('a tagged hit writes nothing until the index no longer covers the value', async () => {
  const cache = createMemoryCache()
  const backend = cache.cacheManager
  const set = backend.set.bind(backend)
  const written: string[] = []
  backend.set = ((key: string, value: unknown, ttl?: number) => {
    written.push(key)
    return set(key, value, ttl)
  }) as typeof backend.set
  const items = cache.tags(['items', 'shop'])

  await items.remember('item', 60, () => 'value')
  written.length = 0
  expect(await items.remember('item', 60, () => 'unused')).toBe('value')
  expect(written).toEqual([])

  // Another tag, or a longer life for the value, does change the index.
  await cache.tags(['sale']).remember('item', 60, () => 'unused')
  expect(written).toHaveLength(4)
  await cache.ttl('item', 3600)
  written.length = 0
  await items.remember('item', 60, () => 'unused')
  expect(written).toHaveLength(4)
  expect(await cache.tags(['sale']).flush()).toBe(1)
  expect(await cache.get('item')).toBeUndefined()
})
