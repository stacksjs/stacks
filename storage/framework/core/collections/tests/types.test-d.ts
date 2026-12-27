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

type _All = [_SyncAll, _AsyncAll, _Piped, _MethodPiped, _Boxes]
export type { _All }
