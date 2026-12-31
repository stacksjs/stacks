import type { Arrayable, Nullable } from '@stacksjs/types/utils'

/**
 * Convert `Arrayable<T>` to `Array<T>`
 *
 * @category Array
 * @example
 * ```ts
 * toArray('foo') // ['foo']
 * toArray(['foo']) // ['foo']
 * toArray(null) // []
 * toArray(undefined) // []
 * toArray(1) // [1]
 * toArray([1]) // [1]
 * toArray({ foo: 'bar' }) // [{ foo: 'bar' }]
 * toArray([{ foo: 'bar' }]) // [{ foo: 'bar' }]
 * ```
 */
export function toArray<T>(array?: Nullable<Arrayable<T>>): Array<T> {
  array = array ?? []
  return Array.isArray(array) ? array : [array]
}

export type NestedArray<T> = T | ReadonlyArray<NestedArray<T>>
export type FlattenElement<T> = T extends readonly (infer U)[] ? FlattenElement<U> : T

/**
 * Flatten `Arrayable<T>` (including arbitrarily nested arrays) to `Array<T>`
 *
 * @category Array
 * @example
 * ```ts
 * flatten([1, [2, [3, [4, [5]]]]]) // [1, 2, 3, 4, 5]
 * ```
 */
export function flatten<T>(array?: Nullable<NestedArray<T>>): FlattenElement<T>[] {
  const out: FlattenElement<T>[] = []
  const root: readonly unknown[] = toArray(array)
  const stack = [{ items: root, index: 0 }]
  // Only ancestors are circular. Shared subarrays contribute once per occurrence.
  const active = new Set([root])

  while (stack.length) {
    const frame = stack[stack.length - 1]!

    if (frame.index >= frame.items.length) {
      active.delete(frame.items)
      stack.pop()
      continue
    }

    const index = frame.index++
    if (!(index in frame.items)) continue

    const item = frame.items[index]

    if (Array.isArray(item)) {
      if (active.has(item)) throw new RangeError('Cannot flatten a circular array')

      active.add(item)
      stack.push({ items: item, index: 0 })
    }
    else {
      out.push(item as FlattenElement<T>)
    }
  }

  return out
}

/**
 * Use rest arguments to merge arrays
 *
 * @category Array
 * @example
 * ```ts
 * mergeArrayable([1, 2], [3, 4], [5, 6]) // [1, 2, 3, 4, 5, 6]
 * ```
 */
export function mergeArrayable<T>(...args: Nullable<Arrayable<T>>[]): Array<T> {
  return args.flatMap(i => toArray(i))
}

export type PartitionFilter<T> = (_i: T, _idx: number, _arr: readonly T[]) => unknown

/**
 * Divide an array into two parts by a filter function
 *
 * @category Array
 * @example
 * ```ts
 * const [odd, even] = partition([1, 2, 3, 4], i => i % 2 != 0)
 * console.log(odd) // [1, 3]
 * console.log(even) // [2, 4]
 * ```
 */
export function partition<T, S extends T>(
  array: readonly T[],
  _f1: (_i: T, _idx: number, _arr: readonly T[]) => _i is S,
): [S[], Exclude<T, S>[]]
export function partition<T>(array: readonly T[], _f1: PartitionFilter<T>): [T[], T[]]
export function partition<T>(array: readonly T[], _f1: PartitionFilter<T>, _f2: PartitionFilter<T>): [T[], T[], T[]]
export function partition<T>(
  array: readonly T[],
  _f1: PartitionFilter<T>,
  _f2: PartitionFilter<T>,
  _f3: PartitionFilter<T>,
): [T[], T[], T[], T[]]
export function partition<T>(
  array: readonly T[],
  _f1: PartitionFilter<T>,
  _f2: PartitionFilter<T>,
  _f3: PartitionFilter<T>,
  _f4: PartitionFilter<T>,
): [T[], T[], T[], T[], T[]]
export function partition<T>(
  array: readonly T[],
  _f1: PartitionFilter<T>,
  _f2: PartitionFilter<T>,
  _f3: PartitionFilter<T>,
  _f4: PartitionFilter<T>,
  _f5: PartitionFilter<T>,
): [T[], T[], T[], T[], T[], T[]]
export function partition<T>(
  array: readonly T[],
  _f1: PartitionFilter<T>,
  _f2: PartitionFilter<T>,
  _f3: PartitionFilter<T>,
  _f4: PartitionFilter<T>,
  _f5: PartitionFilter<T>,
  _f6: PartitionFilter<T>,
): [T[], T[], T[], T[], T[], T[], T[]]

export function partition<T>(array: readonly T[], ...filters: PartitionFilter<T>[]): T[][] {
  const result: T[][] = Array.from({ length: filters.length + 1 })
    .fill(null)
    .map((): T[] => [])

  array.forEach((e, idx, arr) => {
    let i = 0

    for (const filter of filters) {
      if (filter(e, idx, arr)) {
        ;(result[i] as T[]).push(e)
        return
      }

      i += 1
    }

    ;(result[i] as T[]).push(e)
  })
  return result
}

/**
 * Unique an Array
 *
 * @category Array
 * @example
 * ```ts
 * uniq([1, 2, 3, 3, 2, 1]) // [1, 2, 3]
 * ```
 */
export function uniq<T>(array: readonly T[]): T[] {
  return Array.from(new Set(array))
}

/**
 * Unique an Array
 *
 * @param array
 * @example
 * ```ts
 * unique([1, 2, 3, 3, 2, 1]) // [1, 2, 3]
 * ```
 */
export function unique<T>(array: readonly T[]): T[] {
  return uniq(array)
}

/**
 * Unique an Array by a custom equality function
 *
 * @category Array
 * @example
 * ```ts
 * uniqueBy([1, 2, 3, 3, 2, 1], (a, b) => a === b) // [1, 2, 3]
 * ```
 */
export function uniqueBy<T>(array: readonly T[], equalFn: (a: T, b: T) => boolean): T[] {
  return array.reduce((acc: T[], cur: T) => {
    const index = acc.findIndex((item: T) => equalFn(cur, item))
    if (index === -1)
      acc.push(cur)
    return acc
  }, [])
}

/**
 * Get last item
 *
 * @category Array
 * @example
 * ```ts
 * last([1, 2, 3]) // 3
 * ```
 */
export function last(array: readonly []): undefined
export function last<T extends readonly [...unknown[], unknown]>(array: T): T extends readonly [...unknown[], infer L] ? L : never
export function last<T>(array: readonly T[]): T | undefined

export function last<T>(array: readonly T[]): T | undefined {
  return at(array, -1)
}

/**
 * Remove an item from Array.
 *
 * **Mutates the input array** via splice — the original reference shrinks
 * by one element. If you need a non-destructive version, use
 * `array.filter(x => x !== value)` instead.
 *
 * @category Array
 * @example
 * ```ts
 * const arr = [1, 2, 3]
 * remove(arr, 2) // true
 * Arr.remove(arr, 4) // false
 * console.log(arr) // [1, 3]
 */
export function remove<T>(array: T[], value: T): boolean {
  if (!array)
    return false

  const index = Number.isNaN(value)
    ? array.findIndex(item => Number.isNaN(item))
    : array.indexOf(value)

  if (index >= 0) {
    array.splice(index, 1)
    return true
  }

  return false
}

/**
 * Get nth item of Array. Negative for backward
 *
 * @category Array
 * @example
 * ```ts
 * at([1, 2, 3], 1) // 2
 * at([1, 2, 3], -1) // 3
 * at([1, 2, 3], 3) // undefined
 * at([1, 2, 3], -4) // undefined
 * ```
 */
export function at(array: readonly [], index: number): undefined
export function at<T>(array: readonly T[], index: number): T | undefined

export function at<T>(array: readonly T[] | [], index: number): T | undefined {
  const len = array.length
  if (!len)
    return undefined

  if (index < 0)
    index += len

  return array[index]
}

/**
 * Move an item from one index to another
 * @param array
 * @param from
 * @param to
 *
 * @category Array
 * @example
 * ```ts
 * move([1, 2, 3, 4], 0, 2) // [2, 3, 1, 4]
 * move([1, 2, 3, 4], 0, -1) // [2, 3, 4, 1]
 * move([1, 2, 3, 4], -1, 0) // [4, 1, 2, 3]
 * move([1, 2, 3, 4], -1, -2) // [1, 2, 4, 3]
 * move([1, 2, 3, 4], 1, 1) // [1, 2, 3, 4]
 * ```
 */
export function move<T>(array: T[], from: number, to: number): T[] {
  const len = array.length
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to))
    throw new RangeError('move indices must be safe integers')
  if (!len) return array

  if (from < 0)
    from += len

  if (to < 0)
    to += len

  if (from < 0 || from >= len || to < 0 || to > len)
    throw new RangeError('move index is out of bounds')

  const item = array.splice(from, 1)[0]
  array.splice(to, 0, item as T)
  return array
}

/**
 * Clamp a number to the index range of an array.
 *
 * @category Array
 * @example
 * ```ts
 * clampArrayRange([1, 2, 3], 0) // 0
 * clampArrayRange([1, 2, 3], 1) // 1
 * clampArrayRange([1, 2, 3], 2) // 2
 * clampArrayRange([1, 2, 3], 3) // 2
 * clampArrayRange([1, 2, 3], 4) // 2
 * clampArrayRange([1, 2, 3], -1) // 0
 */
// `Math.min(max, Math.max(min, n))`. It is re-exported by `@stacksjs/utils`,
// but importing it from there made this leaf array package depend on utils -
// and through it storage and browser - for one line of arithmetic. That edge
// closed the arrays -> utils -> storage -> arrays cycle.
function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n))
}

export function clampArrayRange(arr: readonly unknown[], n: number): number {
  if (arr.length === 0)
    return 0

  return clamp(n, 0, arr.length - 1)
}

/**
 * Get random items from an array
 *
 * @category Array
 * @example
 * ```ts
 * sample([1, 2, 3, 4], 2) // [2, 3]
 * ```
 */
export function sample<T>(arr: readonly T[], count: number): T[] {
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('sample count must be a non-negative safe integer')
  if (arr.length === 0) return []

  return Array.from({ length: count }, () => arr[Math.floor(Math.random() * arr.length)]!)
}

/**
 * Shuffle an array. This function mutates the array.
 *
 * @category Array
 * @example
 * ```ts
 * shuffle([1, 2, 3, 4]) // [2, 4, 1, 3]
 * ```
 */
export function shuffle<T>(array: T[]): T[] {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[array[i] as T, array[j] as T] = [array[j] as T, array[i] as T]
  }

  return array
}
