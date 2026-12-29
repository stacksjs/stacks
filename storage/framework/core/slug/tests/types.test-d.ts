import type { SlugClaimSet, SlugColumnName, SlugIdColumnName, SlugifyOptions } from '../src'
import { uniqueSlug } from '../src'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const col: SlugColumnName = 'slug'
const idCol: SlugIdColumnName = 'uuid'
const claimed: SlugClaimSet = new Set<string>()
const opts: SlugifyOptions = {
  table: 'migrations',
  column: col,
  idColumn: idCol,
  excludeId: 1,
  claimed,
}

const slugPromise = uniqueSlug('Hello World', opts)
type _SlugReturn = Expect<Equal<typeof slugPromise, Promise<string>>>

const _all: [_SlugReturn] = [true]
void _all
