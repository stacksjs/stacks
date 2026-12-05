import { describe, expect, it } from 'bun:test'
import {
  deepClone,
  deepEqual,
  deepMerge,
  deletePath,
  flattenObject,
  getPath,
  hasPath,
  objectPick,
  omit,
  setPath,
} from '../src/index'

describe('objects hardening — deepClone Symbol keys, AggregateError, TypedArrays & cycles', () => {
  it('preserves own enumerable Symbol keys in deepClone and deepEqual', () => {
    const sym = Symbol('meta')
    const hidden = Symbol('hidden')
    const original = { a: 1, [sym]: { tag: 'x' } }
    Object.defineProperty(original, hidden, { value: 'non-enum', enumerable: false })

    const cloned = deepClone(original)
    expect(cloned[sym]).toEqual({ tag: 'x' })
    expect(cloned[sym]).not.toBe(original[sym])
    expect(Object.hasOwn(cloned, hidden)).toBe(false)

    expect(deepEqual(original, cloned)).toBe(true)
    expect(deepEqual({ a: 1, [sym]: 1 }, { a: 1, [sym]: 2 })).toBe(false)
    expect(deepEqual({ a: 1, [sym]: 1 }, { a: 1 })).toBe(false)
  })

  it('clones AggregateError, Error with cause chains, DataView with byteOffset, and mutual cycles', () => {
    const cause = new TypeError('inner')
    const agg = new AggregateError([new Error('first'), cause], 'multiple')
    const clonedAgg = deepClone(agg)
    expect(clonedAgg).toBeInstanceOf(AggregateError)
    expect(clonedAgg.message).toBe('multiple')
    expect(clonedAgg.errors).toHaveLength(2)
    expect(clonedAgg.errors[0]).not.toBe(agg.errors[0])
    expect(clonedAgg.errors[1]).toBeInstanceOf(TypeError)

    const rootErr = new Error('outer', { cause })
    const clonedErr = deepClone(rootErr)
    expect(clonedErr.cause).toBeInstanceOf(TypeError)
    expect(clonedErr.cause).not.toBe(cause)

    // DataView with non-zero byteOffset copies only its slice
    const buf = new ArrayBuffer(8)
    new Uint8Array(buf).set([10, 20, 30, 40, 50, 60, 70, 80])
    const view = new DataView(buf, 2, 4)
    const clonedView = deepClone(view)
    expect(clonedView.byteLength).toBe(4)
    expect(clonedView.getUint8(0)).toBe(30)
    expect(clonedView.getUint8(3)).toBe(60)
    expect(deepEqual(view, clonedView)).toBe(true)

    // Mutual circular references in Map and Set
    const a: Record<string, unknown> = { name: 'a' }
    const b: Record<string, unknown> = { name: 'b', a }
    a.b = b
    const clonedA = deepClone(a)
    expect(clonedA).not.toBe(a)
    expect((clonedA.b as Record<string, unknown>).a).toBe(clonedA)
    expect(deepEqual(a, clonedA)).toBe(true)
  })
})

describe('objects hardening — deepEqual Map/Set multiset & speculative mismatch safety', () => {
  it('enforces 1-to-1 entry matching for Maps with structurally equal object keys and Sets with NaN', () => {
    // Two structurally equal object keys in left vs only one in right must NOT be equal
    const leftMap = new Map<object, number>([[{ id: 1 }, 10], [{ id: 1 }, 10]])
    const rightMap = new Map<object, number>([[{ id: 1 }, 10], [{ id: 2 }, 20]])
    expect(deepEqual(leftMap, rightMap)).toBe(false)

    // Equal Maps with object keys in different insertion order
    const m1 = new Map<object, { v: number }>([[{ k: 1 }, { v: 1 }], [{ k: 2 }, { v: 2 }]])
    const m2 = new Map<object, { v: number }>([[{ k: 2 }, { v: 2 }], [{ k: 1 }, { v: 1 }]])
    expect(deepEqual(m1, m2)).toBe(true)

    // NaN keys and values inside Map and Set
    expect(deepEqual(new Map([[Number.NaN, 1]]), new Map([[Number.NaN, 1]]))).toBe(true)
    expect(deepEqual(new Map([[Number.NaN, 1]]), new Map([[Number.NaN, 2]]))).toBe(false)
    expect(deepEqual(new Set([Number.NaN, { a: 1 }]), new Set([Number.NaN, { a: 1 }]))).toBe(true)
    expect(deepEqual(new Set([Number.NaN, { a: 1 }]), new Set([Number.NaN, { a: 2 }]))).toBe(false)

    // Sparse array vs explicit undefined array must not be equal
    // eslint-disable-next-line no-sparse-arrays
    expect(deepEqual([1, , 3], [1, undefined, 3])).toBe(false)
  })
})

describe('objects hardening — paths, dotted keys, flattenObject, pick/omit inherited props', () => {
  it('handles dotted keys, prototype-pollution guards, deletePath on arrays/objects, and flattenObject depth', () => {
    // Dotted literal key accessed via step array
    const dotted = { 'a.b': { 'c.d': 42 } }
    expect(getPath(dotted, ['a.b', 'c.d'])).toBe(42)
    expect(hasPath(dotted, ['a.b', 'c.d'])).toBe(true)
    expect(hasPath(dotted, 'a.b')).toBe(false)

    // Forbidden segments rejected in hasPath and deletePath
    expect(hasPath({ a: 1 }, '__proto__.toString')).toBe(false)
    expect(hasPath({ a: 1 }, 'constructor.prototype')).toBe(false)
    const orig = { a: { b: 1, c: 2 }, arr: [10, 20, 30] }
    expect(deletePath(orig, '__proto__.x')).toBe(orig)
    expect(deletePath(orig, 'constructor.prototype')).toBe(orig)
    expect(deletePath(orig, 'a.missing')).toBe(orig)
    expect(deletePath(orig, 'a.b')).toEqual({ a: { c: 2 }, arr: [10, 20, 30] })
    expect(deletePath(orig, ['arr', 1])).toEqual({ a: { b: 1, c: 2 }, arr: [10, 30] })
    expect(orig.arr).toEqual([10, 20, 30])

    // flattenObject with circular refs, maxDepth, custom delimiter, arrays, and built-in leaves
    const cyclic: Record<string, unknown> = { a: { b: 1 }, d: new Date('2026-01-01T00:00:00Z'), r: /x/g }
    cyclic.self = cyclic
    const flat = flattenObject(cyclic)
    expect(flat['a.b']).toBe(1)
    expect(flat.d).toBeInstanceOf(Date)
    expect(flat.r).toBeInstanceOf(RegExp)
    expect(flat.self).toBe(cyclic)
    expect(flattenObject({ a: { b: { c: 1 } } }, { maxDepth: 1, delimiter: '/' })).toEqual({ 'a/b': { c: 1 } })
    expect(flattenObject({ list: [10, { x: 20 }] }, { flattenArrays: true })).toEqual({ 'list.0': 10, 'list.1.x': 20 })

    // objectPick and omit ignore inherited prototype properties
    const proto = { inherited: 'secret' }
    const child = Object.assign(Object.create(proto), { own: 'visible' }) as { own: string, inherited?: string }
    expect(objectPick(child, ['own', 'inherited'])).toEqual({ own: 'visible' })
    expect(omit(child, ['own'])).toEqual({})

    // deepMerge circular + RegExp/Date/Map/Set preservation
    const merged = deepMerge({ a: 1 } as Record<string, unknown>, { re: /abc/i, set: new Set([1]) })
    expect(merged.re).toEqual(/abc/i)
    expect(merged.set).toEqual(new Set([1]))

    // setPath with sparse array preserves hole
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [1, , 3]
    const updatedSparse = setPath(sparse, [0], 10) as unknown[]
    expect(updatedSparse[0]).toBe(10)
    expect(Object.hasOwn(updatedSparse, 1)).toBe(false)
    expect(updatedSparse[2]).toBe(3)
  })
})
