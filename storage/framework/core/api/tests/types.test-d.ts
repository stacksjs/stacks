import type {
  CursorPaginationLinks,
  CursorPaginationMeta,
  PaginationLinks,
  PaginationMeta,
  SimplePaginationLinks,
  SimplePaginationMeta,
} from '../src/resource'
import {
  AllowedFilter,
  AllowedInclude,
  AllowedSort,
  ApiQueryBuilder,
  collection,
  CursorPaginatedResourceCollection,
  JsonResource,
  PaginatedResourceCollection,
  resource,
  SimplePaginatedResourceCollection,
} from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

interface UserRow { id: number, name: string }

// Anonymous resource() and collection() preserve exact transformed payload shapes (no Record<string, any>)
const single = resource({ id: 1, name: 'Ada' }, u => ({ id: u.id, label: u.name.toUpperCase() })).toResponse()
type _Single = Expect<Equal<typeof single, { data: { id: number, label: string } }>>

const list = collection([{ id: 1, name: 'Ada' }] as const, u => ({ id: u.id })).toResponse()
type _List = Expect<Equal<typeof list, { data: { id: number }[] }>>

// Paginated resource collections preserve typed meta & links on toResponse()
class UserResource extends JsonResource<UserRow> {
  toArray() {
    return { id: this.resource.id, name: this.resource.name }
  }
}

declare const offsetCol: PaginatedResourceCollection<UserRow, UserResource>
declare const cursorCol: CursorPaginatedResourceCollection<UserRow, UserResource>
declare const simpleCol: SimplePaginatedResourceCollection<UserRow, UserResource>

type _OffsetMeta = Expect<Equal<ReturnType<typeof offsetCol.toResponse>['meta'], PaginationMeta>>
type _OffsetLinks = Expect<Equal<ReturnType<typeof offsetCol.toResponse>['links'], PaginationLinks>>
type _CursorMeta = Expect<Equal<ReturnType<typeof cursorCol.toResponse>['meta'], CursorPaginationMeta>>
type _CursorLinks = Expect<Equal<ReturnType<typeof cursorCol.toResponse>['links'], CursorPaginationLinks>>
type _SimpleMeta = Expect<Equal<ReturnType<typeof simpleCol.toResponse>['meta'], SimplePaginationMeta>>
type _SimpleLinks = Expect<Equal<ReturnType<typeof simpleCol.toResponse>['links'], SimplePaginationLinks>>

// ApiQueryBuilder preserves typed TQuery across AllowedFilter/AllowedSort/AllowedInclude without any
interface FakeQuery {
  where: (col: string, op: string, val: unknown) => FakeQuery
  get: () => Promise<UserRow[]>
}
declare const qb: FakeQuery
const built = ApiQueryBuilder.for(qb, '?filter[status]=active&sort=-id&include=posts')
  .allowedFilters([
    AllowedFilter.exact('status'),
    AllowedFilter.partial('name'),
    AllowedFilter.callback<FakeQuery>('custom', (q, v) => q.where('x', '=', v)),
  ])
  .allowedSorts([
    AllowedSort.field('id'),
    AllowedSort.callback<FakeQuery>('rank', q => q),
  ])
  .allowedIncludes([
    AllowedInclude.relationship('posts'),
    AllowedInclude.callback<FakeQuery>('extra', q => q),
  ])
type _BuiltQuery = Expect<Equal<ReturnType<typeof built.toQuery>, FakeQuery>>

type _All = [_Single, _List, _OffsetMeta, _OffsetLinks, _CursorMeta, _CursorLinks, _SimpleMeta, _SimpleLinks, _BuiltQuery]
export type { _All }
