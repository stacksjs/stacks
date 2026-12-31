import {
  deepMerge,
  deletePath,
  flattenObject,
  objectEntries,
  objectMap,
  omitBy,
  pickBy,
} from '../src'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const input = { a: 1, b: 'secret', c: { nested: true } } as const

const withoutB = deletePath(input, 'b')
const aVal: 1 = withoutB.a
const withoutBTuple = deletePath(input, ['b'])
const aVal2: 1 = withoutBTuple.a
const nestedDeleted = deletePath(input, 'c.nested')

interface TypedUser {
  id: number
  profile: { name: string }
}
declare const typedUser: TypedUser
const flat = flattenObject(input)
const flatInterface = flattenObject(typedUser)

// objectEntries produces a discriminated union of [key, value] tuples
const mixed = { id: 1, name: 'Ada', active: true }

for (const [k, v] of objectEntries(mixed)) {
  if (k === 'id') {
    const _id: number = v
    void _id
  }
  else if (k === 'name') {
    const _name: string = v
    void _name
  }
}

// pickBy / omitBy narrow keys and preserve per-key property types
const nullable = { id: 1, name: 'Ada' as string | undefined, empty: undefined }
const pickedNums = pickBy(mixed, (v): v is number => typeof v === 'number')
type _PickedNums = Expect<Equal<typeof pickedNums, { id?: number }>>

const defined = omitBy(nullable, (v): v is undefined => v === undefined)
type _Defined = Expect<Equal<typeof defined, { id?: number, name?: string }>>

// objectMap without undefined returns Record<NK, NV> (non-partial)
const doubled = objectMap({ a: 1, b: 2 }, (k, v) => [k, v * 2])
type _Doubled = Expect<Equal<typeof doubled, Record<'a' | 'b', number>>>

const filtered = objectMap({ a: 1, b: 2 }, (k, v) => k === 'a' ? undefined : [k, v])
type _Filtered = Expect<Equal<typeof filtered, Partial<Record<'a' | 'b', number>>>>

// deepMerge with multiple distinct source shapes preserves all merged keys
const merged3 = deepMerge({ a: 1 }, { b: 'two' }, { c: true })
const _ma: number = merged3.a
const _mb: string = merged3.b
const _mc: boolean = merged3.c

void [aVal, aVal2, nestedDeleted, flat, flatInterface, _ma, _mb, _mc]

export function deletedKeysRejected(): void {
  // @ts-expect-error b was omitted by top-level deletePath
  void withoutB.b
  // @ts-expect-error b was omitted by single-element tuple deletePath
  void withoutBTuple.b
  // @ts-expect-error name is not a number key, dropped by pickBy
  void pickedNums.name
  // @ts-expect-error empty is always undefined, dropped by omitBy
  void defined.empty
}

type _All = [_PickedNums, _Defined, _Doubled, _Filtered]
export type { _All }
