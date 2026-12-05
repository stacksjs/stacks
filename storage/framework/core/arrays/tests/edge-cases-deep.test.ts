import { describe, expect, it } from 'bun:test'
import {
  average,
  chunk,
  compact,
  contains,
  containsAll,
  containsAny,
  containsNone,
  containsOnly,
  covariance,
  doesNotContain,
  first,
  flatten,
  interquartileRange,
  max,
  median,
  mergeArrayable,
  min,
  mode,
  partition,
  percentile,
  product,
  range,
  standardDeviation,
  sum,
  tail,
  take,
  takeLast,
  takeWhile,
  toArray,
  uniq,
  uniqueBy,
  variance,
  zScore,
} from '../src/index'

describe('arrays — empty, single-element, large & boundary transforms', () => {
  it('handles empty, single-element, null/undefined, and falsy-preserving compact', () => {
    expect(toArray(null)).toEqual([])
    expect(toArray(undefined)).toEqual([])
    expect(toArray(0)).toEqual([0])
    expect(toArray('')).toEqual([''])
    expect(flatten(null)).toEqual([])
    expect(flatten([1, [2, [3, [4]]]])).toEqual([1, 2, 3, 4])
    expect(mergeArrayable(null, undefined, 1, [2, 3])).toEqual([1, 2, 3])

    // compact preserves 0, '', false, NaN, -0 and drops only null/undefined
    const compacted = compact([0, '', false, Number.NaN, -0, null, undefined, 'ok'])
    expect(compacted).toHaveLength(6)
    expect(compacted[0]).toBe(0)
    expect(compacted[1]).toBe('')
    expect(compacted[2]).toBe(false)
    expect(Number.isNaN(compacted[3] as number)).toBe(true)
    expect(Object.is(compacted[4], -0)).toBe(true)
    expect(compacted[5]).toBe('ok')

    expect(first([])).toBeUndefined()
    expect(first([42])).toBe(42)
    expect(tail([])).toEqual([])
    expect(tail([42])).toEqual([])
  })

  it('validates chunk, take, takeLast, takeWhile, partition, and uniqueBy edge cases', () => {
    expect(chunk([], 3)).toEqual([])
    expect(chunk([1], 5)).toEqual([[1]])
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]])
    expect(() => chunk([1, 2], 0)).toThrow(TypeError)
    expect(() => chunk([1, 2], -1)).toThrow(TypeError)
    expect(() => chunk([1, 2], 1.5)).toThrow(TypeError)
    expect(() => chunk([1, 2], Number.NaN)).toThrow(TypeError)

    expect(take([1, 2, 3], -5)).toEqual([])
    expect(take([1, 2, 3], 0)).toEqual([])
    expect(take([1, 2, 3], 100)).toEqual([1, 2, 3])
    expect(takeLast([1, 2, 3], -2)).toEqual([])
    expect(takeLast([1, 2, 3], 0)).toEqual([])
    expect(takeLast([1, 2, 3], 100)).toEqual([1, 2, 3])
    expect(takeWhile([1, 2, 5, 1], n => n < 3)).toEqual([1, 2])
    expect(takeWhile([], () => true)).toEqual([])

    const [a, b, rest] = partition([1, 2, 3, 4, 5], n => n <= 2, n => n <= 4)
    expect(a).toEqual([1, 2])
    expect(b).toEqual([3, 4])
    expect(rest).toEqual([5])

    // uniq deduplicates NaN and treats -0 / +0 as equal (SameValueZero)
    expect(uniq([Number.NaN, Number.NaN, 0, -0, 1])).toEqual([Number.NaN, 0, 1])
    expect(uniqueBy([{ id: 1, v: 'a' }, { id: 1, v: 'b' }, { id: 2, v: 'c' }], (x, y) => x.id === y.id))
      .toEqual([{ id: 1, v: 'a' }, { id: 2, v: 'c' }])
  })

  it('handles contains family on empty arrays and large inputs', () => {
    expect(contains('a', [])).toBe(false)
    expect(doesNotContain('a', [])).toBe(true)
    expect(containsAll([], ['a'])).toBe(true)
    expect(containsAny([], ['a'])).toBe(false)
    expect(containsNone([], ['a'])).toBe(true)
    expect(containsOnly(['a', 'b'], ['a', 'a', 'b'])).toBe(true)
    expect(containsOnly(['a'], ['a', 'b'])).toBe(false)

    // Large array (10,000 items)
    const big = Array.from({ length: 10_000 }, (_, i) => i)
    expect(sum(big)).toBe(49_995_000)
    expect(min(big)).toBe(0)
    expect(max(big)).toBe(9_999)
    expect(range(big)).toBe(9_999)
  })
})

describe('arrays — math numerical stability, NaN/Infinity/-0 & overflow guards', () => {
  it('throws on empty arrays for statistical functions and guards product overflow', () => {
    expect(() => average([])).toThrow()
    expect(() => median([])).toThrow()
    expect(() => mode([])).toThrow()
    expect(() => min([])).toThrow()
    expect(() => max([])).toThrow()
    expect(() => range([])).toThrow()
    expect(() => variance([])).toThrow()
    expect(() => standardDeviation([])).toThrow()
    expect(() => interquartileRange([])).toThrow()
    expect(() => percentile([], 50)).toThrow()
    expect(() => covariance([], [])).toThrow()
    expect(() => covariance([1, 2], [1])).toThrow()

    expect(product([])).toBe(1)
    expect(product([2, 3, 4])).toBe(24)
    expect(() => product([1e9, 1e9])).toThrow(RangeError)
  })

  it('handles single-element, NaN, Infinity, -0, huge-magnitude overflow prevention, and exact covariance', () => {
    expect(average([7])).toBe(7)
    expect(median([7])).toBe(7)
    expect(mode([7])).toBe(7)
    expect(variance([7])).toBe(0)
    expect(standardDeviation([7])).toBe(0)
    expect(interquartileRange([7])).toBe(0)
    expect(percentile([7], 0)).toBe(7)
    expect(percentile([7], 100)).toBe(7)
    expect(() => percentile([1, 2], -1)).toThrow(RangeError)
    expect(() => percentile([1, 2], 101)).toThrow(RangeError)
    expect(() => percentile([1, 2], Number.NaN)).toThrow(RangeError)

    // Intermediate overflow prevented in average and variance
    expect(average([1e308, 1e308])).toBeCloseTo(1e308, -295)
    expect(variance([1e12 + 1, 1e12 + 2, 1e12 + 3])).toBeCloseTo(2 / 3, 10)
    expect(standardDeviation([1e12 + 1, 1e12 + 2, 1e12 + 3])).toBeCloseTo(Math.sqrt(2 / 3), 10)
    expect(zScore([10, 20, 30], 20)).toBe(0)

    // Exact binary covariance even with large offsets
    expect(covariance([1e9 + 1, 1e9 + 2, 1e9 + 3], [1e9 + 1, 1e9 + 2, 1e9 + 3])).toBeCloseTo(2 / 3, 10)

    // NaN and Infinity propagation
    expect(Number.isNaN(average([1, Number.NaN]))).toBe(true)
    expect(average([1, Number.POSITIVE_INFINITY])).toBe(Number.POSITIVE_INFINITY)
    expect(Number.isNaN(min([1, Number.NaN]))).toBe(true)
    expect(Number.isNaN(max([1, Number.NaN]))).toBe(true)
    // Unsorted IQR does not mutate input
    const unsorted = [8, 2, 6, 4]
    expect(interquartileRange(unsorted)).toBe(4)
    expect(unsorted).toEqual([8, 2, 6, 4])
  })
})
