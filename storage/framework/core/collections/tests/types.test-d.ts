import { collect, LazyCollection, pipeThrough } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// LazyCollection preserves sync vs async tracking across map/filter/reject/flatMap without any
const syncLazy = LazyCollection.make([1, 2, 3])
  .map(n => n * 2)
  .filter((n): n is number => n > 2)
  .all()
type _SyncAll = Expect<Equal<typeof syncLazy, number[]>>

const asyncLazy = LazyCollection.make([1, 2, 3])
  .map(async n => String(n))
  .all()
type _AsyncAll = Expect<Equal<typeof asyncLazy, Promise<string[]>>>

// pipeThrough chains exact types step-by-step without any
const piped = pipeThrough(collect([1, 2, 3]), [
  c => c.all(),
  nums => nums.reduce((a, b) => a + b, 0),
  sum => `sum=${sum}`,
])
type _Piped = Expect<Equal<typeof piped, string>>

// Collection.pipeThrough infers exact chained result
const methodPiped = collect([10, 20]).pipeThrough([
  c => c.all().length,
  len => len > 0,
])
type _MethodPiped = Expect<Equal<typeof methodPiped, boolean>>

// ensure narrows element type without any
class Box { value = 1 }
const boxes = collect([new Box()]).ensure(Box).all()
type _Boxes = Expect<Equal<typeof boxes, Box[]>>

// LazyCollection reject / takeWhile / takeUntil narrow type guards
const mixed = LazyCollection.make<string | number | null>(['a', 1, null])
const nonNull = mixed.reject((x): x is null => x === null).all()
type _NonNull = Expect<Equal<typeof nonNull, Array<string | number>>>

const leadingStrings = mixed.takeWhile((x): x is string => typeof x === 'string').all()
type _LeadingStrings = Expect<Equal<typeof leadingStrings, string[]>>

const untilNull = mixed.takeUntil((x): x is null => x === null).all()
type _UntilNull = Expect<Equal<typeof untilNull, Array<string | number>>>

// LazyCollection first / last / sole narrow type guards and non-undefined defaults
const firstNum = mixed.first((x): x is number => typeof x === 'number')
const firstNumWithDefault = mixed.first((x): x is number => typeof x === 'number', 0)
const firstWithFallback = LazyCollection.make([1, 2, 3]).first(undefined, 'empty' as const)
const lastStr = mixed.last((x): x is string => typeof x === 'string', 'fallback')
const soleNum = mixed.sole((x): x is number => typeof x === 'number')

type _FirstNum = Expect<Equal<typeof firstNum, number | undefined>>
type _FirstNumWithDefault = Expect<Equal<typeof firstNumWithDefault, number>>
type _FirstWithFallback = Expect<Equal<typeof firstWithFallback, number | 'empty'>>
type _LastStr = Expect<Equal<typeof lastStr, string>>
type _SoleNum = Expect<Equal<typeof soleNum, number>>

// LazyCollection.sum narrows object keys to numeric properties
interface OrderLine { name: string, total: number, qty?: number }
const lines = LazyCollection.make<OrderLine>([{ name: 'Widget', total: 10, qty: 2 }])
const _totalSum = lines.sum('total')
const _qtySum = lines.sum('qty')
// @ts-expect-error non-numeric key rejected when numeric keys exist
const _badSum = lines.sum('name')
void _totalSum
void _qtySum
void _badSum

type _All = [
  _SyncAll,
  _AsyncAll,
  _Piped,
  _MethodPiped,
  _Boxes,
  _NonNull,
  _LeadingStrings,
  _UntilNull,
  _FirstNum,
  _FirstNumWithDefault,
  _FirstWithFallback,
  _LastStr,
  _SoleNum,
]
export type { _All }
