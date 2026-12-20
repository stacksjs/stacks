import { describe, expect, it } from 'bun:test'
import { deepClone, deepEqual, deletePath, flattenObject, hasPath } from '../src/index'

describe('deepClone', () => {
  it('returns primitives and functions unchanged', () => {
    const fn = () => 42
    expect(deepClone(null)).toBeNull()
    expect(deepClone(undefined)).toBeUndefined()
    expect(deepClone(42)).toBe(42)
    expect(deepClone('hello')).toBe('hello')
    expect(deepClone(true)).toBe(true)
    expect(deepClone(fn)).toBe(fn)
  })

  it('deeply clones nested objects, arrays, Date, RegExp, URL, Map, Set, and TypedArrays', () => {
    const original = {
      nested: { a: [1, { b: 2 }] },
      date: new Date('2026-01-15T12:00:00Z'),
      regex: /hello/gi,
      url: new URL('https://stacksjs.com/docs'),
      map: new Map<string, { count: number }>([['k', { count: 3 }]]),
      set: new Set([{ id: 1 }]),
      bytes: new Uint8Array([1, 2, 3]),
    }
    original.regex.lastIndex = 2

    const cloned = deepClone(original)
    expect(cloned).not.toBe(original)
    expect(cloned.nested).not.toBe(original.nested)
    expect(cloned.nested.a).not.toBe(original.nested.a)
    expect(cloned.date).toBeInstanceOf(Date)
    expect(cloned.date).not.toBe(original.date)
    expect(cloned.date.getTime()).toBe(original.date.getTime())
    expect(cloned.regex).toBeInstanceOf(RegExp)
    expect(cloned.regex.source).toBe('hello')
    expect(cloned.regex.flags).toBe('gi')
    expect(cloned.regex.lastIndex).toBe(2)
    expect(cloned.url.href).toBe('https://stacksjs.com/docs')
    expect(cloned.map.get('k')).toEqual({ count: 3 })
    expect(cloned.map.get('k')).not.toBe(original.map.get('k'))
    expect(Array.from(cloned.set)[0]).toEqual({ id: 1 })
    expect(Array.from(cloned.set)[0]).not.toBe(Array.from(original.set)[0])
    expect(cloned.bytes).toEqual(new Uint8Array([1, 2, 3]))
    cloned.bytes[0] = 99
    expect(original.bytes[0]).toBe(1)
  })

  it('handles circular references and preserves null-prototype and __proto__ data keys', () => {
    const cyclic: Record<string, unknown> = { name: 'root' }
    cyclic.self = cyclic
    const clonedCyclic = deepClone(cyclic)
    expect(clonedCyclic).not.toBe(cyclic)
    expect(clonedCyclic.self).toBe(clonedCyclic)

    const nullProto = Object.create(null) as Record<string, unknown>
    nullProto.a = 1
    const clonedNull = deepClone(nullProto)
    expect(Object.getPrototypeOf(clonedNull)).toBeNull()
    expect(clonedNull.a).toBe(1)

    const parsed = JSON.parse('{"__proto__":{"isAdmin":true},"x":1}')
    const clonedParsed = deepClone(parsed)
    expect(Object.getPrototypeOf(clonedParsed)).toBe(Object.prototype)
    expect(Object.hasOwn(clonedParsed, '__proto__')).toBe(true)
    expect((clonedParsed as Record<string, unknown>).isAdmin).toBeUndefined()
  })
})

describe('deepEqual', () => {
  it('compares Errors by type, name, message and cause, and boxed primitives by value', () => {
    expect(deepEqual(new Error('a'), new Error('a'))).toBe(true)
    expect(deepEqual(new Error('a'), new Error('b'))).toBe(false)
    expect(deepEqual({ e: new Error('a') }, { e: new Error('b') })).toBe(false)
    expect(deepEqual(new TypeError('a'), new Error('a'))).toBe(false)
    expect(deepEqual(new Error('a', { cause: 1 }), new Error('a', { cause: 2 }))).toBe(false)
    expect(deepEqual(Object(1), Object(1))).toBe(true)
    expect(deepEqual(Object(1), Object(2))).toBe(false)
    expect(deepEqual(Object('x'), Object(1))).toBe(false)
  })

  it('compares primitives, NaN, nested structures, and built-in objects accurately', () => {
    expect(deepEqual(1, 1)).toBe(true)
    expect(deepEqual(Number.NaN, Number.NaN)).toBe(true)
    expect(deepEqual(0, -0)).toBe(true)
    expect(deepEqual(1, '1')).toBe(false)
    expect(deepEqual(null, undefined)).toBe(false)

    expect(deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true)
    expect(deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] })).toBe(false)
    expect(deepEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false)

    expect(deepEqual(new Date(1000), new Date(1000))).toBe(true)
    expect(deepEqual(new Date(1000), new Date(2000))).toBe(false)
    expect(deepEqual(new Date('invalid'), new Date('invalid'))).toBe(true)
    expect(deepEqual(/abc/gi, /abc/gi)).toBe(true)
    expect(deepEqual(/abc/g, /abc/i)).toBe(false)
    expect(deepEqual(new Map([['a', { x: 1 }]]), new Map([['a', { x: 1 }]]))).toBe(true)
    expect(deepEqual(new Map([['a', 1]]), new Map([['a', 2]]))).toBe(false)
    expect(deepEqual(new Set([{ a: 1 }, { b: 2 }]), new Set([{ b: 2 }, { a: 1 }]))).toBe(true)
    expect(deepEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true)
    expect(deepEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false)
    expect(deepEqual(new Uint8Array([1, 2]), new Int8Array([1, 2]))).toBe(false)
  })

  it('handles circular graphs without infinite recursion', () => {
    const a: Record<string, unknown> = { v: 1 }
    a.self = a
    const b: Record<string, unknown> = { v: 1 }
    b.self = b
    const c: Record<string, unknown> = { v: 2 }
    c.self = c

    expect(deepEqual(a, b)).toBe(true)
    expect(deepEqual(a, c)).toBe(false)
  })
})

describe('hasPath', () => {
  it('checks own property existence for dotted strings and step arrays including undefined leaves', () => {
    const obj = { a: { b: undefined, c: null, d: 0, list: ['x', 'y'] } }
    expect(hasPath(obj, 'a.b')).toBe(true)
    expect(hasPath(obj, ['a', 'b'])).toBe(true)
    expect(hasPath(obj, 'a.c')).toBe(true)
    expect(hasPath(obj, 'a.d')).toBe(true)
    expect(hasPath(obj, ['a', 'list', 1])).toBe(true)
    expect(hasPath(obj, ['a', 'list', 5])).toBe(false)
    expect(hasPath(obj, 'a.missing')).toBe(false)
    expect(hasPath(obj, '')).toBe(false)
    expect(hasPath(obj, [])).toBe(false)
    expect(hasPath(null, 'a')).toBe(false)
  })

  it('blocks prototype-pollution segments (__proto__, constructor, prototype)', () => {
    const obj = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}}}')
    expect(hasPath(obj, '__proto__')).toBe(false)
    expect(hasPath(obj, '__proto__.polluted')).toBe(false)
    expect(hasPath(obj, ['__proto__', 'polluted'])).toBe(false)
    expect(hasPath(obj, 'constructor')).toBe(false)
    expect(hasPath(obj, ['constructor', 'prototype', 'x'])).toBe(false)
    expect(hasPath({ prototype: { a: 1 } }, 'prototype.a')).toBe(false)
    expect(hasPath({}, 'toString')).toBe(false)
  })
})

describe('deletePath', () => {
  it('immutably deletes nested object properties and array elements', () => {
    const original = { a: { b: 1, c: 2 }, list: [10, 20, 30], keep: { x: 1 } }
    const withoutB = deletePath(original, 'a.b')
    expect(withoutB).toEqual({ a: { c: 2 }, list: [10, 20, 30], keep: { x: 1 } })
    expect(original.a.b).toBe(1)
    expect(withoutB.keep).toBe(original.keep)

    const withoutMiddle = deletePath(original, ['list', 1])
    expect(withoutMiddle.list).toEqual([10, 30])
    expect(original.list).toEqual([10, 20, 30])

    // Missing or empty path returns source unchanged
    expect(deletePath(original, 'a.nonexistent')).toBe(original)
    expect(deletePath(original, [])).toBe(original)
  })

  it('refuses prototype-pollution segments without modifying anything', () => {
    const original = { safe: 1 }
    expect(deletePath(original, '__proto__.polluted')).toBe(original)
    expect(deletePath(original, ['constructor', 'prototype'])).toBe(original)
    expect(deletePath(original, ['prototype', 'x'])).toBe(original)
  })
})

describe('flattenObject', () => {
  it('flattens nested plain objects with configurable delimiter, maxDepth, and array option', () => {
    const nested = {
      a: { b: { c: 1 }, d: 2 },
      empty: {},
      tags: ['x', 'y'],
      date: new Date('2026-01-01T00:00:00Z'),
    }

    expect(flattenObject(nested)).toEqual({
      'a.b.c': 1,
      'a.d': 2,
      empty: {},
      tags: ['x', 'y'],
      date: nested.date,
    })

    expect(flattenObject({ a: { b: { c: 1 } } }, '_')).toEqual({ a_b_c: 1 })
    expect(flattenObject({ a: { b: { c: 1 } } }, { maxDepth: 1 })).toEqual({ 'a.b': { c: 1 } })
    expect(flattenObject({ a: [10, { b: 20 }] }, { flattenArrays: true })).toEqual({ 'a.0': 10, 'a.1.b': 20 })
  })

  it('skips prototype-pollution keys and breaks circular references safely', () => {
    const malicious = JSON.parse('{"__proto__":{"isAdmin":true},"constructor":{"bad":1},"prototype":{"bad":2},"ok":{"a":1}}')
    const flattened = flattenObject(malicious)
    expect(flattened).toEqual({ 'ok.a': 1 })
    expect(({} as Record<string, unknown>).isAdmin).toBeUndefined()

    const cyclic: Record<string, unknown> = { a: 1 }
    cyclic.self = cyclic
    const flatCyclic = flattenObject(cyclic)
    expect(flatCyclic.a).toBe(1)
    expect(flatCyclic.self).toBe(cyclic)
  })
})

it('flattens only present array indices and keeps explicit undefined values', () => {
  const items = new Array(100)
  items[99] = undefined
  const flat = flattenObject({ items }, { flattenArrays: true })
  expect(Object.keys(flat)).toEqual(['items.99'])
})

it('keeps symbol siblings at every level when deleting a nested key', () => {
  const meta = Symbol('meta')
  const source = { [meta]: {}, child: { [meta]: {}, remove: 1 } }
  const result = deletePath(source, 'child.remove')
  expect(result[meta]).toBe(source[meta])
  expect(result.child[meta]).toBe(source.child[meta])
})

it('leaves the source unchanged when array length cannot be deleted', () => {
  const source = { list: [1, 2] }
  expect(deletePath(source, 'list.length')).toBe(source)
})

it('preserves shared built-in keys so cloned Map lookups still work', () => {
  const keys = [new Date(), /x/, new URL('https://example.com'), new ArrayBuffer(3), new Uint16Array(2), new DataView(new ArrayBuffer(4))]
  const copied = deepClone({ keys, lookup: new Map(keys.map((key, index) => [key, index])) })
  copied.keys.forEach((key, index) => {
    expect(key).not.toBe(keys[index])
    expect(copied.lookup.get(key)).toBe(index)
  })
})

it('matches Map entries structurally even if one key is shared across both maps', () => {
  const shared = { id: 1 }
  const left = new Map([[shared, 'a'], [{ id: 1 }, 'b']])
  const right = new Map([[shared, 'b'], [{ id: 1 }, 'a']])
  expect(deepEqual(left, right)).toBe(true)
  expect(deepEqual(left, deepClone(right))).toBe(true)
})

it('compares named and symbol properties on sparse arrays', () => {
  const meta = Symbol('meta')
  const source = Object.assign(new Array(5), { label: 'a', [meta]: 1 })
  expect(deepEqual(source, deepClone(source))).toBe(true)
  expect(deepEqual(source, Object.assign(deepClone(source), { label: 'b' }))).toBe(false)
  expect(deepEqual(source, Object.assign(deepClone(source), { [meta]: 2 }))).toBe(false)
})

it('still distinguishes non-enumerable array elements from holes', () => {
  const source = Object.defineProperty(new Array(2), 1, { value: 1 })
  expect(deepEqual(source, new Array(2))).toBe(false)
})
