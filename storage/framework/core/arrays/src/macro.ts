import { contains, containsAll, containsAny, containsNone, containsOnly, doesNotContain } from './contains'
import {
  at,
  clampArrayRange,
  flatten,
  last,
  mergeArrayable,
  move,
  partition,
  remove,
  sample,
  shuffle,
  toArray,
  uniq,
  uniqueBy,
} from './helpers'
import { average, median, mode, range, sum } from './math'

export const Arr: {
  contains: typeof contains
  containsAll: typeof containsAll
  containsAny: typeof containsAny
  containsNone: typeof containsNone
  containsOnly: typeof containsOnly
  doesNotContain: typeof doesNotContain
  toArray: typeof toArray
  flatten: typeof flatten
  mergeArrayable: typeof mergeArrayable
  partition: typeof partition
  random: <T>(arr: readonly T[], count?: number) => T[]
  sample: <T>(arr: readonly T[], count?: number) => T[]
  unique: typeof uniq
  uniqueBy: typeof uniqueBy
  last: typeof last
  remove: typeof remove
  at: typeof at
  range: typeof range
  move: typeof move
  clampArrayRange: typeof clampArrayRange
  shuffle: typeof shuffle
  sum: typeof sum
  average: typeof average
  avg: typeof average
  median: typeof median
  mode: typeof mode
} = {
  contains,
  containsAll,
  containsAny,
  containsNone,
  containsOnly,
  doesNotContain,
  toArray,
  flatten,
  mergeArrayable,
  partition,

  /**
   * Returns a random item/s from the array
   */
  random<T>(arr: readonly T[], count = 1): T[] {
    // Null and undefined items are items: filtering them after sampling
    // returned fewer than `count`.
    return sample(arr, count)
  },

  /**
   * Returns random item/s from the array
   */
  sample<T>(arr: readonly T[], count = 1): T[] {
    return sample(arr, count)
  },

  unique: uniq,
  uniqueBy,
  last,
  remove,
  at,
  range,
  move,
  clampArrayRange,
  shuffle,
  sum,
  average,
  avg: average,
  median,
  mode,
}
