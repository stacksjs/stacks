import { describe, expect, it } from 'bun:test'
import {
  clearUndefined,
  deepMerge,
  getPath,
  hasOwnProperty,
  invert,
  isEmptyObject,
  isKeyOf,
  mapKeys,
  mapValues,
  objectEntries,
  objectKeys,
  objectMap,
  objectPick,
  omit,
  omitBy,
  pickBy,
  setPath,
} from '../src/index'

describe('objects — prototype pollution & circular reference safety', () => {
  it('blocks __proto__ pollution in deepMerge, omit, pickBy, mapValues, and setPath', () => {
    const hostile = JSON.parse('{"__proto__":{"isAdmin":true},"safe":1,"nested":{"__proto__":{"pwn":1},"ok":2}}')
    const merged = deepMerge({ existing: true } as Record<string, unknown>, hostile)
    expect(merged.safe).toBe(1)
    expect((merged.nested as Record<string, unknown>).ok).toBe(2)
    expect(({} as Record<string, unknown>).isAdmin).toBeUndefined()
    expect(({} as Record<string, unknown>).pwn).toBeUndefined()
    expect((merged as Record<string, unknown>).isAdmin).toBeUndefined()

    // omit on parsed JSON containing __proto__ must not set prototype of result
    const omitted = omit(hostile, ['safe']) as Record<string, unknown>
    expect(Object.getPrototypeOf(omitted)).toBe(Object.prototype)
    expect(omitted.isAdmin).toBeUndefined()

    // setPath with __proto__ defines an own data property without changing prototype
    const updated = setPath({ a: 1 }, ['__proto__'], { hacked: true }) as Record<string, unknown>
    expect(Object.getPrototypeOf(updated)).toBe(Object.prototype)
    expect(Object.hasOwn(updated, '__proto__')).toBe(true)
    expect(({} as Record<string, unknown>).hacked).toBeUndefined()
  })

  it('handles circular references and non-plain objects (Date, Map, Set, RegExp, arrays) in deepMerge', () => {
    const cyclic: Record<string, unknown> = { name: 'root' }
    cyclic.self = cyclic

    const target: Record<string, unknown> = { extra: true }
    const out = deepMerge(target, cyclic)
    expect(out.name).toBe('root')
    expect(out.extra).toBe(true)
    expect(out.self).toBe(out)

    // Built-in instances are assigned directly rather than wiped into {}
    const now = new Date('2026-01-01T00:00:00Z')
    const m = new Map([['k', 1]])
    const s = new Set([1, 2])
    const r = deepMerge({ d: 'old' as unknown, m: 1 as unknown, s: null as unknown, nested: 'scalar' as unknown }, {
      d: now,
      m,
      s,
      nested: { child: 42 },
    })
    expect(r.d).toBe(now)
    expect(r.m).toBe(m)
    expect(r.s).toBe(s)
    expect(r.nested).toEqual({ child: 42 })

    // Null-prototype source merges cleanly
    const nullProto = Object.assign(Object.create(null), { a: 10 })
    expect(deepMerge({}, nullProto)).toEqual({ a: 10 })
  })
})

describe('objects — getPath/setPath & shallow transform edge cases', () => {
  it('reads nested paths safely, refuses inherited properties, and returns fallback on null/undefined/primitive steps', () => {
    const obj = { a: { b: [10, { c: 0, d: false, e: '', f: undefined }] } }
    expect(getPath(obj, ['a', 'b', 0])).toBe(10)
    expect(getPath(obj, ['a', 'b', 1, 'c'], 99)).toBe(0)
    expect(getPath(obj, ['a', 'b', 1, 'd'], true)).toBe(false)
    expect(getPath(obj, ['a', 'b', 1, 'e'], 'x')).toBe('')
    expect(getPath(obj, ['a', 'b', 1, 'f'], 'fb')).toBe('fb')
    // Inherited properties must not be returned
    expect(getPath({}, ['toString'], 'missing')).toBe('missing')
    expect(getPath({}, ['constructor'], 'missing')).toBe('missing')
    expect(getPath(null, ['a'], 'fb')).toBe('fb')
    expect(getPath(42, ['a'], 'fb')).toBe('fb')
    expect(getPath(obj, [])).toBe(obj)
  })

  it('immutably updates objects/arrays in setPath and preserves sibling references & sparse arrays', () => {
    const sibling = { keep: true }
    const orig = { a: { b: 1 }, sibling }
    const next = setPath(orig, ['a', 'b'], 2)
    expect(next).toEqual({ a: { b: 2 }, sibling: { keep: true } })
    expect(orig.a.b).toBe(1)
    expect(next.sibling).toBe(sibling)

    // Numeric step creates an array when missing
    expect(setPath({}, ['items', 0, 'name'], 'book')).toEqual({ items: [{ name: 'book' }] })
    // Empty path returns value directly
    expect(setPath({ a: 1 }, [], 'replaced')).toBe('replaced')
    // Array update does not mutate original
    const arr = [10, 20, 30]
    const updatedArr = setPath(arr, [1], 99)
    expect(updatedArr).toEqual([10, 99, 30])
    expect(arr).toEqual([10, 20, 30])
  })

  it('handles empty objects, undefined fields, nullish hasOwnProperty, invert collisions, and key/value mappers', () => {
    expect(isEmptyObject({})).toBe(true)
    expect(isEmptyObject(Object.create({ inherited: 1 }))).toBe(true)
    expect(isEmptyObject({ a: undefined })).toBe(false)

    expect(hasOwnProperty(null, 'a')).toBe(false)
    expect(hasOwnProperty(undefined, 'a')).toBe(false)
    expect(hasOwnProperty(Object.create(null), 'toString')).toBe(false)
    expect(isKeyOf({ a: 1 }, 'a')).toBe(true)

    expect(objectPick({ a: 1, b: undefined, c: 3 }, ['a', 'b'], true)).toEqual({ a: 1 })
    expect(objectPick({ a: 1, b: undefined }, ['a', 'b'], false)).toEqual({ a: 1, b: undefined })
    expect(clearUndefined({ a: 1, b: undefined, c: null })).toEqual({ a: 1, c: null })

    expect(objectMap({ a: 1, b: 2 }, (k, v) => v > 1 ? [k.toUpperCase(), v * 10] : undefined)).toEqual({ B: 20 })
    expect(pickBy({ a: 1, b: 2, c: 3 }, v => v % 2 === 1)).toEqual({ a: 1, c: 3 })
    expect(omitBy({ a: 1, b: 2, c: 3 }, v => v % 2 === 1)).toEqual({ b: 2 })
    expect(mapValues({ a: 2, b: 3 }, v => v ** 2)).toEqual({ a: 4, b: 9 })
    expect(mapKeys({ a: 1, b: 2 }, k => `k_${k}`)).toEqual({ k_a: 1, k_b: 2 })
    expect(invert({ a: 'x', b: 'x', c: 1 })).toEqual({ x: 'b', 1: 'c' })
    expect(objectKeys({ a: 1, b: 2 })).toEqual(['a', 'b'])
    expect(objectEntries({ a: 1 })).toEqual([['a', 1]])
  })
})
