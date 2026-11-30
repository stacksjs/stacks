import { describe, expect, test } from 'bun:test'
import { createMemoryCache } from '../src'

describe('@stacksjs/cache edge cases', () => {
  test('preserves falsy values (false, 0, empty string, null) without confusing them for cache misses', async () => {
    const store = createMemoryCache({ prefix: 'edge-falsy' })

    await store.set('bool-false', false, 60)
    await store.set('num-zero', 0, 60)
    await store.set('empty-str', '', 60)
    await store.set('null-val', null, 60)

    expect(await store.has('bool-false')).toBe(true)
    expect(await store.get<boolean>('bool-false')).toBe(false)

    expect(await store.has('num-zero')).toBe(true)
    expect(await store.get<number>('num-zero')).toBe(0)

    expect(await store.has('empty-str')).toBe(true)
    expect(await store.get<string>('empty-str')).toBe('')

    expect(await store.has('null-val')).toBe(true)
    expect(await store.get<null>('null-val')).toBeNull()

    expect(await store.has('never-set')).toBe(false)
    expect(await store.get('never-set')).toBeUndefined()
  })

  test('isolates mutated objects when cloning is enabled and handles nested structures', async () => {
    const store = createMemoryCache({ prefix: 'edge-clone', useClones: true })
    const original = { nested: { items: [1, 2, 3] } }
    await store.set('obj', original, 60)

    // Mutating caller reference after set must not corrupt cached entry
    original.nested.items.push(999)
    const fetched = await store.get<typeof original>('obj')
    expect(fetched?.nested.items).toEqual([1, 2, 3])
  })

  test('handles special characters, colons, unicode, and prototype-named keys safely', async () => {
    const store = createMemoryCache({ prefix: 'edge-keys' })
    const trickyKeys = [
      '__proto__',
      'constructor',
      'toString',
      'hasOwnProperty',
      'user:123:profile:*',
      '🚀/unicode/キー',
      'key with spaces\tand\ttabs',
    ]

    for (const key of trickyKeys)
      await store.set(key, `val:${key}`, 60)

    for (const key of trickyKeys)
      expect(await store.get<string>(key)).toBe(`val:${key}`)

    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  test('remember() does not cache rejected promises and returns cached falsy values without recomputing', async () => {
    const store = createMemoryCache({ prefix: 'edge-remember' })

    let failCalls = 0
    await expect(store.remember('failing', 60, async () => {
      failCalls++
      throw new Error('upstream failure')
    })).rejects.toThrow('upstream failure')
    expect(failCalls).toBe(1)
    expect(await store.has('failing')).toBe(false)

    // Falsy 0 must be cached and NOT recomputed on second call
    let zeroCalls = 0
    const first = await store.remember<number>('zero-key', 60, async () => {
      zeroCalls++
      return 0
    })
    const second = await store.remember<number>('zero-key', 60, async () => {
      zeroCalls++
      return 42
    })
    expect(first).toBe(0)
    expect(second).toBe(0)
    expect(zeroCalls).toBe(1)
  })
})
