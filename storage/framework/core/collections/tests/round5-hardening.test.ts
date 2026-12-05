import { describe, expect, it } from 'bun:test'
import { collect, dot, LazyCollection } from '../src'

describe('@stacksjs/collections Round 5 hardening', () => {
  it('supports Promise-returning non-async callbacks in map/filter/reject/flatMap without double invocation', async () => {
    const mapCalls: number[] = []
    const mapped = await LazyCollection.make([1, 2, 3, 4])
      .map((n) => {
        mapCalls.push(n)
        return Promise.resolve(n * 10)
      })
      .take(2)
      .toArray()
    expect(mapped).toEqual([10, 20])
    expect(mapCalls).toEqual([1, 2]) // no duplicate call on first element, short-circuits on take(2)

    const filtered = await LazyCollection.make([1, 2, 3, 4])
      .filter(n => Promise.resolve(n % 2 === 0))
      .toArray()
    expect(filtered).toEqual([2, 4])

    const rejected = await LazyCollection.make([1, 2, 3, 4])
      .reject(n => Promise.resolve(n % 2 === 0))
      .toArray()
    expect(rejected).toEqual([1, 3])

    const flatMapped = await LazyCollection.make([1, 2])
      .flatMap(n => Promise.resolve([n, n * 100]))
      .toArray()
    expect(flatMapped).toEqual([1, 100, 2, 200])

    // Non-async factory returning an AsyncIterable
    const fromFactory = await LazyCollection.make(() => (async function* () {
      yield 'a'
      yield 'b'
    })()).toArray()
    expect(fromFactory).toEqual(['a', 'b'])

    // for-await-of on non-async Promise-returning mapper
    const viaForAwait: number[] = []
    for await (const val of LazyCollection.make([5, 6]).map(n => Promise.resolve(n + 1))) {
      viaForAwait.push(val)
    }
    expect(viaForAwait).toEqual([6, 7])
  })

  it('serializes concurrent remember() async iterator pulls behind a shared pendingNext and recovers from errors', async () => {
    let inFlight = 0
    let maxInFlight = 0
    let pulls = 0

    const remembered = LazyCollection.make(async function* () {
      for (const item of [10, 20, 30]) {
        pulls++
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await Bun.sleep(10)
        inFlight--
        yield item
      }
    }).remember()

    const [a, b, c] = await Promise.all([
      remembered.toArray(),
      remembered.toArray(),
      remembered.toArray(),
    ])
    expect(a).toEqual([10, 20, 30])
    expect(b).toEqual([10, 20, 30])
    expect(c).toEqual([10, 20, 30])
    expect(pulls).toBe(3)
    expect(maxInFlight).toBe(1)

    // Failed iterator clears cleanly so a subsequent iteration can retry
    let attempt = 0
    const flaky = LazyCollection.make(async function* () {
      attempt++
      if (attempt === 1) throw new Error('transient')
      yield 99
    }).remember()

    await expect(flaky.toArray()).rejects.toThrow('transient')
    expect(await flaky.toArray()).toEqual([99])
  })

  it('guards dot() prepend against UNSAFE_KEYS prototype pollution', () => {
    expect(dot({ a: 1 }, '__proto__')).toEqual({})
    expect(dot({ a: 1 }, 'foo.constructor')).toEqual({})
    expect(dot({ a: 1 }, 'prototype')).toEqual({})
    expect(collect([{ a: 1 }]).dot('__proto__').all()).toEqual([{}])
    expect(({} as Record<string, unknown>).a).toBeUndefined()
  })

  it('throws RangeError on LazyCollection.range(NaN, ...)', () => {
    expect(() => LazyCollection.range(Number.NaN, 5)).toThrow(RangeError)
    expect(() => LazyCollection.range(1, Number.NaN)).toThrow(RangeError)
    expect(() => LazyCollection.range(1, Number.POSITIVE_INFINITY)).toThrow(RangeError)
  })

  it('take(-k) uses an O(1) circular ring buffer for sync and async streams', async () => {
    expect(LazyCollection.range(1, 10).take(-3).toArray()).toEqual([8, 9, 10])
    expect(LazyCollection.range(1, 2).take(-5).toArray()).toEqual([1, 2])
    const asyncTail = await LazyCollection.make(async function* () {
      for (let i = 1; i <= 10; i++) yield i
    }).take(-4).toArray()
    expect(asyncTail).toEqual([7, 8, 9, 10])
  })
})
