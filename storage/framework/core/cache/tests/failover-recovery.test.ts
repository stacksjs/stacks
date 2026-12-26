import type { StacksCache } from '../src'
import { afterEach, expect, spyOn, test } from 'bun:test'
import { createFailoverCache, createMemoryCache } from '../src'

const OPERATIONS = ['get', 'mget', 'set', 'mset', 'del', 'has', 'flush', 'take', 'add', 'increment', 'decrement'] as const

/** A memory store that can be taken down, and that counts what it is asked. */
function breakable(): { store: StacksCache, calls: string[], down: boolean } {
  const store = createMemoryCache()
  const state = { store, calls: [] as string[], down: false }
  const backend = store.cacheManager as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
  for (const name of OPERATIONS) {
    const original = backend[name]!.bind(backend)
    backend[name] = async (...args) => {
      state.calls.push(name)
      if (state.down) throw new Error('connection refused')
      return original(...args)
    }
  }
  return state
}

const spies: Array<{ mockRestore: () => void }> = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

test('what was deleted or replaced during an outage does not come back after it', async () => {
  const primary = breakable()
  const cache = createFailoverCache([primary.store, createMemoryCache()], { silent: true })
  await cache.mset([{ key: 'role', value: 'admin' }, { key: 'price', value: 10 }, { key: 'token', value: 'abc' }, { key: 'kept', value: 1 }])

  primary.down = true
  await cache.del('role')
  await cache.set('price', 20)
  await cache.take('token')
  primary.down = false

  const answers = await Promise.all([cache.get('role'), cache.get('price'), cache.get('token'), cache.get('kept')])
  expect(answers).toEqual([undefined, undefined, undefined, 1])

  primary.calls.length = 0
  await cache.get('kept')
  expect(primary.calls).toEqual(['get'])
})

test('a flush during an outage empties the store that missed it', async () => {
  const primary = breakable()
  const cache = createFailoverCache([primary.store, createMemoryCache()], { silent: true })
  await cache.set('a', 1)
  primary.down = true
  await cache.flush()
  expect(await cache.get('a')).toBeUndefined()
  primary.down = false
  expect(await cache.get('a')).toBeUndefined()
})

test('a second outage does not serve what the first one left in the stand-in', async () => {
  const primary = breakable()
  const cache = createFailoverCache([primary.store, createMemoryCache()], { silent: true })
  primary.down = true
  await cache.set('stock', 5)
  await cache.set('untouched', 'x')
  primary.down = false
  await cache.set('stock', 0)
  primary.down = true
  expect(await cache.get('stock')).toBeUndefined()
  expect(await cache.get('untouched')).toBe('x')
})

test('a store that stays down is reported once, and every failover still reaches the callback', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  spies.push(warn)
  const primary = breakable()
  let failovers = 0
  const cache = createFailoverCache([primary.store, createMemoryCache()], { onFailover: () => { failovers++ } })
  primary.down = true
  for (let i = 0; i < 20; i++) await cache.get(`key-${i}`)
  expect(warn).toHaveBeenCalledTimes(1)
  expect(failovers).toBe(20)
})
