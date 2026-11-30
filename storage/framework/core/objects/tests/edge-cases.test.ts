import { describe, expect, test } from 'bun:test'
import {
  clearUndefined,
  deepMerge,
  hasOwnProperty,
  isKeyOf,
  objectEntries,
  objectKeys,
  objectMap,
  objectPick,
} from '../src'

describe('@stacksjs/objects adversarial edge cases', () => {
  test('deepMerge blocks __proto__ and constructor.prototype pollution, preserves built-ins, and survives cycles', () => {
    const payload = JSON.parse('{"__proto__":{"polluted":true},"nested":{"safe":1}}') as Record<string, unknown>
    const target: Record<string, unknown> = { nested: { existing: 2 } }
    deepMerge(target, payload)

    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(target.nested).toEqual({ existing: 2, safe: 1 })

    const ctorPayload = JSON.parse('{"constructor":{"prototype":{"ctorPolluted":true}}}') as Record<string, unknown>
    deepMerge({}, ctorPayload)
    expect(({} as Record<string, unknown>).ctorPolluted).toBeUndefined()

    // Non-plain objects (Date, Map, Set) are assigned directly rather than flattened to {}
    const now = new Date('2026-01-01T00:00:00Z')
    const map = new Map([['k', 'v']])
    const set = new Set([1, 2])
    const merged = deepMerge({ d: 'old' as unknown, m: null as unknown, s: 0 as unknown }, { d: now, m: map, s: set })
    expect(merged.d).toBe(now)
    expect(merged.m).toBe(map)
    expect(merged.s).toBe(set)

    // Circular source graph terminates cleanly
    const cyclic: Record<string, unknown> = { a: 1 }
    cyclic.self = cyclic
    const dest: Record<string, unknown> = {}
    expect(() => deepMerge(dest, cyclic)).not.toThrow()
    expect(dest.a).toBe(1)
    expect(dest.self).toBe(dest)
  })

  test('objectPick, clearUndefined, objectMap, objectKeys, objectEntries, and hasOwnProperty handle null/undefined/inherited keys', () => {
    const picked = objectPick({ a: 1, b: undefined, c: 3 }, ['a', 'b'], true)
    expect(picked).toEqual({ a: 1 })
    expect('b' in picked).toBe(false)

    const obj: { a: number, b: undefined | string } = { a: 1, b: undefined }
    clearUndefined(obj)
    expect('b' in obj).toBe(false)

    const mapped = objectMap({ a: 1, b: 2 }, (k, v) => v > 1 ? [k.toUpperCase(), v * 10] : undefined)
    expect(mapped).toEqual({ B: 20 })

    expect(objectKeys({ x: 1, y: 2 })).toEqual(['x', 'y'])
    expect(objectEntries({ x: 1 })).toEqual([['x', 1]])
    expect(hasOwnProperty(null, 'a')).toBe(false)
    expect(hasOwnProperty(undefined, 'a')).toBe(false)
    expect(hasOwnProperty({ a: 1 }, 'toString')).toBe(false)
    expect(hasOwnProperty({ a: 1 }, 'a')).toBe(true)
    expect(isKeyOf({ a: 1 }, 'a')).toBe(true)
  })
})
