import { deletePath, flattenObject } from '../src'

const input = { a: 1, b: 'secret', c: { nested: true } } as const

const withoutB = deletePath(input, 'b')
const aVal: 1 = withoutB.a
const withoutBTuple = deletePath(input, ['b'])
const aVal2: 1 = withoutBTuple.a
const nestedDeleted = deletePath(input, 'c.nested')

const flat = flattenObject(input)

void [aVal, aVal2, nestedDeleted, flat]

export function deletedKeysRejected(): void {
  // @ts-expect-error b was omitted by top-level deletePath
  void withoutB.b
  // @ts-expect-error b was omitted by single-element tuple deletePath
  void withoutBTuple.b
}
