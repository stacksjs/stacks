import {
  Arr,
  average,
  contains,
  containsAll,
  covariance,
  first,
  flatten,
  last,
  median,
  percentile,
  tail,
  takeLastWhile,
  takeWhile,
  union,
  variance,
} from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// flatten recursively unwraps arbitrarily deep nested arrays
const deepFlat = flatten([1, [2, [3, [4, [5]]]]])
const deepFlatTyped = flatten<number>([1, [2, [3]]])
type _DeepFlat = Expect<Equal<typeof deepFlat, number[]>>
type _DeepFlatTyped = Expect<Equal<typeof deepFlatTyped, number[]>>

// first / last / tail preserve tuple element types and non-empty guarantees
const tuple = ['head', 42, true] as const
const h = first(tuple)
const l = last(tuple)
const t = tail(tuple)
const emptyFirst = first([] as const)
const emptyLast = last([] as const)
const emptyTail = tail([] as const)
declare const dynamicNums: number[]
const dynFirst = first(dynamicNums)
const dynLast = last(dynamicNums)

type _Head = Expect<Equal<typeof h, 'head'>>
type _Last = Expect<Equal<typeof l, true>>
type _Tail = Expect<Equal<typeof t, [42, true]>>
type _EmptyFirst = Expect<Equal<typeof emptyFirst, undefined>>
type _EmptyLast = Expect<Equal<typeof emptyLast, undefined>>
type _EmptyTail = Expect<Equal<typeof emptyTail, []>>
type _DynFirst = Expect<Equal<typeof dynFirst, number | undefined>>
type _DynLast = Expect<Equal<typeof dynLast, number | undefined>>

// takeWhile and takeLastWhile narrow element types via type guards
declare const mixed: Array<string | number>
const leadingStrs = takeWhile(mixed, (x): x is string => typeof x === 'string')
const trailingNums = takeLastWhile(mixed, (x): x is number => typeof x === 'number')
type _LeadingStrs = Expect<Equal<typeof leadingStrs, string[]>>
type _TrailingNums = Expect<Equal<typeof trailingNums, number[]>>

// union supports heterogeneous readonly arrays
const merged = union([1, 2] as const, ['a', 'b'] as const)
type _Merged = Expect<Equal<typeof merged, Array<1 | 2 | 'a' | 'b'>>>

// contains and math helpers accept readonly arrays / const tuples
const roStrings = ['foo', 'bar'] as const
const roNums = [1, 2, 3, 4] as const
const _c1: boolean = contains('foo', roStrings)
const _c2: boolean = containsAll(['foo'] as const, roStrings)
const _m1: number = average(roNums) + median(roNums) + variance(roNums) + percentile(roNums, 50) + covariance(roNums, roNums)
void _c1
void _c2
void _m1

// Arr facade preserves all narrowed overloads (partition type guards, tuple last, recursive flatten, readonly inputs)
const [arrStrs, arrNums] = Arr.partition(mixed, (x): x is string => typeof x === 'string')
const arrLast = Arr.last(tuple)
const arrFlat = Arr.flatten([1, [2, [3]]])
const _arrAvg: number = Arr.average(roNums) + Arr.sum(roNums)
const _arrHas: boolean = Arr.contains('foo', roStrings)
void _arrAvg
void _arrHas

type _ArrPartition = Expect<Equal<[typeof arrStrs, typeof arrNums], [string[], number[]]>>
type _ArrLast = Expect<Equal<typeof arrLast, true>>
type _ArrFlat = Expect<Equal<typeof arrFlat, number[]>>

type _All = [
  _DeepFlat,
  _DeepFlatTyped,
  _Head,
  _Last,
  _Tail,
  _EmptyFirst,
  _EmptyLast,
  _EmptyTail,
  _DynFirst,
  _DynLast,
  _LeadingStrs,
  _TrailingNums,
  _Merged,
  _ArrPartition,
  _ArrLast,
  _ArrFlat,
]
export type { _All }
