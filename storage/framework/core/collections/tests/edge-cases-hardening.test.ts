import { describe, expect, it } from 'bun:test'
import {
  collect,
  dot,
  LazyCollection,
  multiply,
  select,
  sliding,
  splitIn,
  undot,
  value,
} from '../src/index'

describe('collections hardening — circular references, prototype safety & large inputs', () => {
  it('does not stack-overflow on circular objects/arrays in dot() while preserving shared DAG references', () => {
    const shared = { x: 1 }
    const dag = { a: shared, b: shared }
    expect(dot(dag)).toEqual({ 'a.x': 1, 'b.x': 1 })

    const circular: Record<string, unknown> = { name: 'root' }
    circular.self = circular
    expect(dot(circular)).toEqual({ name: 'root' })

    const circularArr: unknown[] = [1]
    circularArr.push(circularArr)
    expect(dot(circularArr)).toEqual({ 0: 1 })
  })

  it('prevents inherited prototype leakage and __proto__ mutation in select() and value()', () => {
    const rows = [{ id: 1, name: 'Ada' }]
    const picked = select(rows, ['id', 'toString' as never, 'constructor' as never])
    expect(picked).toEqual([{ id: 1 } as never])
    expect(Object.hasOwn(picked[0]!, 'toString')).toBe(false)

    // Own __proto__ from JSON.parse does not mutate picked object prototype
    const hostileRow = JSON.parse('{"__proto__":{"polluted":true},"id":7}') as Record<string, unknown>
    const pickedHostile = select([hostileRow], ['id', '__proto__'])
    expect(Object.getPrototypeOf(pickedHostile[0])).toBe(Object.prototype)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    // value() must not return Object.prototype methods when own property is absent
    expect(value(rows, 'toString' as never, 'fallback')).toBe('fallback')
    expect(value(rows, 'constructor' as never, 'fallback')).toBe('fallback')
    expect(value(rows, 'id', 99)).toBe(1)
  })

  it('handles large multiply without spread stack overflow and guards NaN/Infinity in splitIn/sliding/multiply', () => {
    const large = Array.from({ length: 150_000 }, (_, i) => i)
    const doubled = multiply(large, 1)
    expect(doubled).toHaveLength(150_000)
    expect(doubled[0]).toBe(0)
    expect(doubled[149_999]).toBe(149_999)

    expect(multiply([1, 2], Number.NaN)).toEqual([])
    expect(multiply([1, 2], Number.POSITIVE_INFINITY)).toEqual([])
    expect(splitIn([1, 2, 3], Number.NaN)).toEqual([])
    expect(splitIn([1, 2, 3], Number.POSITIVE_INFINITY)).toEqual([])
    expect(() => sliding([1, 2, 3], Number.POSITIVE_INFINITY)).toThrow(RangeError)
    expect(() => sliding([1, 2, 3], 2, Number.POSITIVE_INFINITY)).toThrow(RangeError)

    // undot ignores prototype pollution and handles empty keys safely
    expect(undot({ 'a.b.c': 1, '__proto__.x': 2 })).toEqual({ a: { b: { c: 1 } } })
  })
})

describe('collections hardening — LazyCollection NaN/SameValueZero, remember(), sliding, and async edges', () => {
  it('returns empty on take(NaN) without hanging on infinite streams (sync and async)', async () => {
    let pulled = 0
    const infiniteSync = LazyCollection.make(function* () {
      while (true) {
        pulled++
        yield pulled
      }
    })
    expect(infiniteSync.take(Number.NaN).all()).toEqual([])
    expect(pulled).toBe(0)

    let asyncPulled = 0
    const infiniteAsync = LazyCollection.make(async function* () {
      while (true) {
        asyncPulled++
        yield asyncPulled
      }
    })
    expect(await infiniteAsync.take(Number.NaN).all()).toEqual([])
    expect(asyncPulled).toBe(0)
  })

  it('uses SameValueZero in LazyCollection.contains() and guards prototype keys', async () => {
    expect(LazyCollection.make([Number.NaN, -0, 1]).contains(Number.NaN)).toBe(true)
    expect(LazyCollection.make([-0]).contains(0)).toBe(true)
    expect(LazyCollection.make([{ v: Number.NaN }]).contains('v', Number.NaN)).toBe(true)
    expect(LazyCollection.make([{ a: 1 }]).contains('toString' as never, Object.prototype.toString as never)).toBe(false)

    // Negative take retains last N elements
    expect(LazyCollection.make([1, 2, 3, 4, 5]).take(-2).all()).toEqual([4, 5])
    // A count larger than any array, or -Infinity, keeps everything instead of throwing.
    expect(LazyCollection.make([1, 2, 3]).take(-(2 ** 32)).all()).toEqual([1, 2, 3])
    expect(LazyCollection.make([1, 2, 3]).take(Number.NEGATIVE_INFINITY).all()).toEqual([1, 2, 3])
    expect(LazyCollection.make([1, 2, 3, 4, 5]).skip(Number.NaN).all()).toEqual([1, 2, 3, 4, 5])
    expect(LazyCollection.make([1, 2, 3, 4, 5]).skip(-3).all()).toEqual([1, 2, 3, 4, 5])

    // remember() caches partial consumption and resumes from upstream only for new items
    let calls = 0
    const remembered = LazyCollection.make(function* () {
      for (const n of [10, 20, 30, 40]) {
        calls++
        yield n
      }
    }).remember()

    expect(remembered.take(2).all()).toEqual([10, 20])
    expect(calls).toBe(2)
    expect(remembered.take(2).all()).toEqual([10, 20])
    expect(calls).toBe(2)
    expect(remembered.all()).toEqual([10, 20, 30, 40])
    expect(calls).toBe(4)
  })

  it('handles LazyCollection chunk/sliding step > size, unique with NaN/-0, and collect() integration', async () => {
    expect(() => LazyCollection.make([1, 2]).chunk(0)).toThrow(RangeError)
    expect(() => LazyCollection.make([1, 2]).chunk(Number.NaN)).toThrow(RangeError)
    expect(() => LazyCollection.make([1, 2]).chunk(Number.POSITIVE_INFINITY)).toThrow(RangeError)
    expect(LazyCollection.make([1, 2, 3, 4, 5, 6]).sliding(2, 3).all()).toEqual([[1, 2], [4, 5]])
    expect(LazyCollection.make([Number.NaN, Number.NaN, -0, 0, 1]).unique().all()).toEqual([Number.NaN, -0, 1])

    const asyncSum = await LazyCollection.make(async function* () {
      yield { amount: 10 }
      yield { amount: Number.NaN }
      yield { amount: 25 }
    }).sum('amount')
    expect(asyncSum).toBe(35)

    // Synchronous iteration on async LazyCollection throws TypeError
    const asyncOnly = LazyCollection.make(async function* () {
      yield 1
    })
    expect(() => [...asyncOnly]).toThrow(TypeError)

    // Extended collect() chaining
    const chained = collect([1, 2, 3, 4]).sliding(2, 1).all()
    expect(chained).toEqual([[1, 2], [2, 3], [3, 4]])
  })
})
