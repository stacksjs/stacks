import { afterEach, expect, setSystemTime, test } from 'bun:test'
import { ExpiringRegistry } from '../src/expiring-registry'

afterEach(() => { setSystemTime() })

test('an entry ends with its time, or later when its work is due later', () => {
  const dropped: string[] = []
  const registry = new ExpiringRegistry<number>({ max: 10, ttlMs: 1000, onDrop: key => dropped.push(key) })
  setSystemTime(new Date('2026-01-01T00:00:00Z'))
  registry.set('soon', 1)
  registry.set('delayed', 2, 5000)
  registry.set('done', 3)
  registry.delete('done')
  setSystemTime(new Date('2026-01-01T00:00:02Z'))
  expect(registry.get('soon')).toBeUndefined()
  expect(registry.get('delayed')).toBe(2)
  expect(dropped).toEqual(['soon'])
})

test('a full registry drops what has ended first, then the oldest', () => {
  const dropped: string[] = []
  const registry = new ExpiringRegistry<number>({ max: 3, ttlMs: 1000, onDrop: key => dropped.push(key) })
  setSystemTime(new Date('2026-01-01T00:00:00Z'))
  registry.set('a', 1, 60_000)
  registry.set('b', 2)
  registry.set('c', 3, 60_000)
  setSystemTime(new Date('2026-01-01T00:00:02Z'))
  registry.set('d', 4)
  expect(dropped).toEqual(['b'])
  registry.set('e', 5)
  expect(dropped).toEqual(['b', 'a'])
  expect(registry.size).toBe(3)
})
