import { describe, expect, it } from 'bun:test'
import {
  at,
  chunk,
  clampArrayRange,
  compact,
  countBy,
  difference,
  drop,
  dropLast,
  dropLastWhile,
  dropWhile,
  finiteNumeric,
  flatten,
  groupBy,
  intersection,
  keyBy,
  maxBy,
  meanBy,
  mergeDailySeries,
  minBy,
  move,
  remove,
  sample,
  shuffle,
  sortBy,
  splitAt,
  splitWhen,
  sumBy,
  summarizeSeries,
  takeLastWhile,
  times,
  union,
  unzip,
  zip,
  zipWith,
} from '../src/index'

describe('arrays hardening — NaN/-0 equality, sparse arrays & prototype-key grouping', () => {
  it('removes NaN via SameValueZero and distinguishes undefined/null/sparse elements', () => {
    const withNaN = [1, Number.NaN, 2, Number.NaN]
    expect(remove(withNaN, Number.NaN)).toBe(true)
    expect(withNaN).toHaveLength(3)
    expect(Number.isNaN(withNaN[2]!)).toBe(true)
    expect(remove([1, 2], Number.NaN)).toBe(false)

    // -0 matches +0 in SameValueZero set operations (Set normalizes -0 to +0 in union)
    expect(difference([Number.NaN, -0, 1, 2], [Number.NaN, 0])).toEqual([1, 2])
    expect(intersection([Number.NaN, -0, 1], [Number.NaN, 0])).toEqual([Number.NaN, -0])
    expect(union([Number.NaN, -0], [Number.NaN, 0, 1])).toEqual([Number.NaN, 0, 1])

    // Sparse arrays: compact drops holes, flatten handles nested empty/sparse arrays
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [1, , undefined, null, 0, '']
    expect(compact(sparse)).toEqual([1, 0, ''])
    expect(flatten([[], [1, [, 2]]])).toEqual([1, 2])
  })

  it('guards __proto__, constructor, and toString keys in groupBy, keyBy, and countBy', () => {
    const keys = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', '__proto__']
    const grouped = groupBy(keys, k => k)
    expect(Object.getPrototypeOf(grouped)).toBe(Object.prototype)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.hasOwn(grouped, '__proto__')).toBe(true)
    expect(grouped['__proto__' as keyof typeof grouped]).toEqual(['__proto__', '__proto__'])
    expect(grouped.constructor).toEqual(['constructor'])
    expect(grouped.toString).toEqual(['toString'])

    const keyed = keyBy(
      [{ k: '__proto__', v: 1 }, { k: 'constructor', v: 2 }, { k: 'toString', v: 3 }],
      item => item.k,
    )
    expect(Object.getPrototypeOf(keyed)).toBe(Object.prototype)
    expect(Object.hasOwn(keyed, '__proto__')).toBe(true)
    expect(keyed.toString).toEqual({ k: 'toString', v: 3 })

    const counted = countBy(keys, k => k)
    expect(counted['__proto__' as keyof typeof counted]).toBe(2)
    expect(counted.constructor).toBe(1)
    expect(counted.toString).toBe(1)

    // undefined keys are dropped cleanly
    expect(groupBy([1, 2, 3], n => (n % 2 === 0 ? 'even' : undefined))).toEqual({ even: [2] })
  })
})

describe('arrays hardening — sortBy stability, Infinity/NaN tie-breaking & transform edges', () => {
  it('breaks ties cleanly on Infinity, NaN, and Invalid Dates across multi-selector sortBy', () => {
    const items = [
      { score: Number.POSITIVE_INFINITY, name: 'b' },
      { score: Number.POSITIVE_INFINITY, name: 'a' },
      { score: Number.NaN, name: 'z' },
      { score: Number.NaN, name: 'y' },
      { score: 10, name: 'c' },
    ]
    const sorted = sortBy(items, x => x.score, x => x.name)
    expect(sorted.map(x => x.name)).toEqual(['c', 'a', 'b', 'y', 'z'])

    // Invalid Date tie-breaking falls through to secondary selector
    const dated = [
      { d: new Date('invalid'), id: 2 },
      { d: new Date('invalid'), id: 1 },
      { d: new Date('2024-01-01T00:00:00Z'), id: 3 },
    ]
    expect(sortBy(dated, x => x.d, x => x.id).map(x => x.id)).toEqual([3, 1, 2])

    // Stability preserved for equal keys with bigint and boolean selectors
    const stable = [
      { flag: true, tag: 'first', big: 10n },
      { flag: false, tag: 'second', big: 2n },
      { flag: true, tag: 'third', big: 10n },
    ]
    expect(sortBy(stable, { by: x => x.flag, order: 'desc' }).map(x => x.tag)).toEqual(['first', 'third', 'second'])
    expect(sortBy(stable, x => x.big).map(x => x.tag)).toEqual(['second', 'first', 'third'])
  })

  it('validates chunk/times/sample/move bounds and zip/unzip/split/drop/maxBy/minBy edge cases', () => {
    expect(() => chunk([1, 2], Number.POSITIVE_INFINITY)).toThrow(TypeError)
    expect(() => chunk([1, 2], Number.NEGATIVE_INFINITY)).toThrow(TypeError)
    expect(() => times(-1, i => i)).toThrow(TypeError)
    expect(() => times(Number.NaN, i => i)).toThrow(TypeError)
    expect(() => times(1.5, i => i)).toThrow(TypeError)
    expect(times(0, i => i)).toEqual([])

    expect(sample([], 5)).toEqual([])
    expect(sample([1, 2, 3], 0)).toEqual([])
    expect(() => sample([1, 2], -1)).toThrow(RangeError)
    expect(() => sample([1, 2], Number.NaN)).toThrow(RangeError)
    expect(() => sample([1, 2], Number.POSITIVE_INFINITY)).toThrow(RangeError)

    const toShuffle = [1, 2, 3, 4, 5]
    const shuffled = shuffle([...toShuffle])
    expect(shuffled.sort((a, b) => a - b)).toEqual(toShuffle)
    expect(shuffle([])).toEqual([])
    expect(shuffle([42])).toEqual([42])

    expect(() => move([1, 2], 0, 5)).toThrow(RangeError)
    expect(() => move([1, 2], Number.NaN, 0)).toThrow(RangeError)
    expect(move([], 0, 0)).toEqual([])
    expect(clampArrayRange([], 5)).toBe(0)
    expect(at([], 0)).toBeUndefined()
    expect(at([10, 20], -3)).toBeUndefined()

    // zip / zipWith / unzip with unequal lengths and empty arrays
    expect(zip([1, 2, 3], ['a'])).toEqual([[1, 'a']])
    expect(zip([], ['a'])).toEqual([])
    expect(zipWith([1, 2, 3], [10, 20], (a, b, i) => a + b + i)).toEqual([11, 23])
    expect(unzip([])).toEqual([[], []])
    expect(unzip([[1, 'a'], [2, 'b']])).toEqual([[1, 2], ['a', 'b']])

    // drop / takeLastWhile / splitAt / splitWhen / minBy / maxBy / meanBy / sumBy
    expect(drop([1, 2, 3], Number.NaN)).toEqual([1, 2, 3])
    expect(dropLast([1, 2, 3], Number.POSITIVE_INFINITY)).toEqual([])
    expect(dropWhile([1, 2, 3], () => true)).toEqual([])
    expect(dropLastWhile([1, 2, 3], () => true)).toEqual([])
    expect(takeLastWhile([1, 5, 2, 1], n => n < 3)).toEqual([2, 1])
    expect(splitAt([1, 2, 3], -10)).toEqual([[], [1, 2, 3]])
    expect(splitWhen([1, 2, 3], n => n > 10)).toEqual([[1, 2, 3], []])

    // minBy/maxBy skip NaN values and return undefined if all are NaN
    expect(maxBy([{ v: Number.NaN }, { v: -5 }, { v: -2 }], x => x.v)).toEqual({ v: -2 })
    expect(minBy([{ v: Number.NaN }, { v: 5 }, { v: 2 }], x => x.v)).toEqual({ v: 2 })
    expect(maxBy([{ v: Number.NaN }], x => x.v)).toBeUndefined()
    expect(minBy([{ v: Number.NaN }], x => x.v)).toBeUndefined()
    expect(meanBy([], (x: number) => x)).toBeUndefined()
    expect(sumBy([], (x: number) => x)).toBe(0)
  })

  it('handles invalid calendar dates, prototype keys, and non-finite numbers in daily series', () => {
    expect(finiteNumeric(null)).toBeNull()
    expect(finiteNumeric(false)).toBeNull()
    expect(finiteNumeric('   ')).toBeNull()
    expect(finiteNumeric(Number.POSITIVE_INFINITY)).toBeNull()
    expect(finiteNumeric('0')).toBe(0)

    const merged = mergeDailySeries([
      { day: '2024-02-30', source: 'bad', values: { steps: 100 } },
      { day: '2024-02-29', source: 'watch', values: { __proto__: 42, steps: 5000, sleep: 'bad' } },
      { day: '2024-02-29', source: 'phone', values: { steps: 3000, sleep: 7.5 } },
    ], ['watch', 'phone'])
    expect(merged).toHaveLength(1)
    expect(merged[0]!.date).toBe('2024-02-29')
    expect(merged[0]!.values.steps).toBe(5000)
    expect(merged[0]!.values.sleep).toBe(7.5)
    expect(merged[0]!.sources.sleep).toBe('phone')
    expect(Object.getPrototypeOf(merged[0]!.values)).toBe(Object.prototype)

    const summary = summarizeSeries([
      { date: '2024-01-03', value: Number.NaN },
      { date: '2024-01-02', value: 0 },
      { date: '2024-01-01', value: 10 },
    ])
    expect(summary.count).toBe(2)
    expect(summary.latest?.date).toBe('2024-01-02')
    expect(summary.lowest).toBe(0)
    expect(summary.highest).toBe(10)
    expect(summary.average).toBe(5)
  })
})
