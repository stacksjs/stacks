import { describe, expect, it } from 'bun:test'
import {
  chunkWhile,
  collect,
  dot,
  ensure,
  ItemNotFoundError,
  LazyCollection,
  MultipleItemsFoundError,
  multiply,
  pipeInto,
  pipeThrough,
  select,
  sliding,
  splitIn,
  undot,
  value,
} from '../src/index'

describe('collections — dot/undot prototype-pollution guards & nested edges', () => {
  it('blocks __proto__, constructor, and prototype in dot and undot', () => {
    const hostile = JSON.parse('{"safe":{"a":1},"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}}}')
    const flattened = dot(hostile)
    expect(flattened).toEqual({ 'safe.a': 1 })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    const expanded = undot({
      'user.name': 'Ada',
      '__proto__.polluted': true,
      'constructor.prototype.evil': 1,
      'a.prototype.b': 2,
    })
    expect(expanded).toEqual({ user: { name: 'Ada' } })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(({} as Record<string, unknown>).evil).toBeUndefined()
  })

  it('preserves empty nested arrays/objects and overwrites scalar collisions in undot', () => {
    expect(dot({ emptyArr: [], emptyObj: {}, nested: [1, { a: 2 }] })).toEqual({
      'emptyArr': [],
      'emptyObj': {},
      'nested.0': 1,
      'nested.1.a': 2,
    })
    expect(dot({})).toEqual({})
    expect(dot([])).toEqual({})

    // Scalar overwritten by deeper path segment in undot
    expect(undot({ 'a': 1, 'a.b': 2 })).toEqual({ a: { b: 2 } })
  })
})

describe('collections — sliding, splitIn, ensure, multiply, chunkWhile, select, value, pipe', () => {
  it('handles empty, single-element, fractional, and invalid boundaries', () => {
    expect(sliding([], 2, 1)).toEqual([])
    expect(sliding([1], 2, 1)).toEqual([])
    expect(sliding([1, 2, 3, 4], 2, 2)).toEqual([[1, 2], [3, 4]])
    expect(sliding([1, 2, 3], 2.9, 1.9)).toEqual([[1, 2], [2, 3]])
    expect(() => sliding([1, 2], 0)).toThrow(RangeError)
    expect(() => sliding([1, 2], 2, 0)).toThrow(RangeError)
    expect(() => sliding([1, 2], Number.NaN)).toThrow(RangeError)

    expect(splitIn([], 3)).toEqual([])
    expect(splitIn([1, 2, 3], 0)).toEqual([])
    expect(splitIn([1, 2, 3], -2)).toEqual([])
    expect(splitIn([1, 2, 3, 4, 5], 2)).toEqual([[1, 2, 3], [4, 5]])
    expect(splitIn([1, 2], 5)).toEqual([[1], [2]])

    expect(multiply([1, 2], 0)).toEqual([])
    expect(multiply([1, 2], -3)).toEqual([])
    expect(multiply([], 5)).toEqual([])
    expect(multiply([1, 2], 2.7)).toEqual([1, 2, 1, 2])

    expect(chunkWhile([], () => true)).toEqual([])
    expect(chunkWhile(['a'], () => false)).toEqual([['a']])
    expect(chunkWhile(['a', 'a', 'b', 'b', 'a'], (cur, _i, chunk) => cur === chunk[0])).toEqual([['a', 'a'], ['b', 'b'], ['a']])
  })

  it('validates ensure types (primitives, null, array, object, class constructors) and select/value/pipe', () => {
    class Box { constructor(readonly n: number) {} }
    expect(ensure([1, 'a', null, [1], { x: 1 }, new Box(1)], ['number', 'string', 'null', 'array', 'object', Box])).toHaveLength(6)
    // null is not 'object', array is not 'object'
    expect(() => ensure([null], 'object')).toThrow(TypeError)
    expect(() => ensure([[1]], 'object')).toThrow(TypeError)
    expect(() => ensure([1, 'bad'], 'number')).toThrow(/index 1/)

    expect(select([{ a: 1, b: 2 }, null as never, { a: 3 }], ['a'])).toEqual([{ a: 1 }, {} as never, { a: 3 }])
    expect(value([], 'a' as never, 'fallback')).toBe('fallback')
    expect(value([{ a: undefined }], 'a', 'fallback')).toBe('fallback')
    expect(value([{ a: 0 }], 'a', 99)).toBe(0)

    class Wrapper<T> { constructor(readonly col: T) {} }
    const wrapped = collect([1, 2, 3]).pipeInto(Wrapper)
    expect(wrapped.col.all()).toEqual([1, 2, 3])
    expect(pipeInto([1, 2], Wrapper).col).toEqual([1, 2])
    expect(pipeThrough(2, [n => n * 3, n => n + 1])).toBe(7)
  })
})

describe('collections — LazyCollection streaming, short-circuiting & async edges', () => {
  it('short-circuits infinite generators and validates range bounds', () => {
    let yielded = 0
    const infinite = LazyCollection.make(function* () {
      let i = 1
      while (true) {
        yielded++
        yield i++
      }
    })

    const firstThreeEvens = infinite.filter(n => n % 2 === 0).take(3).all()
    expect(firstThreeEvens).toEqual([2, 4, 6])
    expect(yielded).toBe(6)

    expect(LazyCollection.range(5, 1, -2).all()).toEqual([5, 3, 1])
    expect(() => LazyCollection.range(1, 5, 0)).toThrow(RangeError)
    expect(() => LazyCollection.range(1, 5, -1)).toThrow(RangeError)
    expect(() => LazyCollection.range(5, 1, 1)).toThrow(RangeError)
  })

  it('handles sole() empty/single/multiple errors and async generators', async () => {
    expect(() => LazyCollection.make([]).sole()).toThrow(ItemNotFoundError)
    expect(LazyCollection.make([42]).sole()).toBe(42)
    expect(() => LazyCollection.make([1, 2]).sole()).toThrow(MultipleItemsFoundError)

    const asyncCol = LazyCollection.make(async function* () {
      yield 10
      yield 20
      yield 30
    })
    expect(asyncCol.isAsync).toBe(true)
    expect(await asyncCol.map(n => n * 2).filter(n => n > 20).all()).toEqual([40, 60])
  })
})
