import { describe, expect, it } from 'bun:test'
import {
  AllowedFilter,
  AllowedInclude,
  AllowedSort,
  ApiQueryBuilder,
  apiQueryOpenApiParameters,
  applyOperationDeprecation,
  CursorPaginatedResourceCollection,
  InvalidQueryError,
  JsonResource,
  PaginatedResourceCollection,
  SimplePaginatedResourceCollection,
} from '../src/index'

interface MockCall {
  op: string
  args: unknown[]
}

function createMockQuery(rows: any[] = []) {
  const calls: MockCall[] = []
  const query: any = {
    calls,
    where(...args: unknown[]) {
      calls.push({ op: 'where', args })
      return query
    },
    whereIn(...args: unknown[]) {
      calls.push({ op: 'whereIn', args })
      return query
    },
    whereNotIn(...args: unknown[]) {
      calls.push({ op: 'whereNotIn', args })
      return query
    },
    orderBy(...args: unknown[]) {
      calls.push({ op: 'orderBy', args })
      return query
    },
    with(...args: unknown[]) {
      calls.push({ op: 'with', args })
      return query
    },
    select(...args: unknown[]) {
      calls.push({ op: 'select', args })
      return query
    },
    popular(...args: unknown[]) {
      calls.push({ op: 'scope:popular', args })
      return query
    },
    async get() {
      return rows
    },
    async paginate(opts: unknown) {
      calls.push({ op: 'paginate', args: [opts] })
      return { data: rows, meta: { current_page: 1, per_page: 10, total: rows.length, last_page: 1, from: 1, to: rows.length } }
    },
    async cursorPaginate(opts: unknown) {
      calls.push({ op: 'cursorPaginate', args: [opts] })
      return { data: rows, next_cursor: 'cur_2', prev_cursor: null, per_page: 10, has_more_pages: true }
    },
  }
  return query
}

describe('Spatie-style ApiQueryBuilder', () => {
  it('applies exact, partial, scope, operator, callback filters, sorts, includes, and fields', async () => {
    const q = createMockQuery([{ id: 1, name: 'Pro Plan' }])
    const req = new Request(
      'https://api.test/products?filter[status]=active,pending&filter[name]=pro&filter[price][gte]=100&filter[price][lte]=500&filter[popular]=true&filter[custom]=vip&sort=-created_at,name&include=author,comments.user&fields[products]=id,name',
    )

    let callbackArgs: unknown[] | undefined
    const rows = await ApiQueryBuilder.for(q, req)
      .allowedFilters([
        AllowedFilter.exact('status'),
        AllowedFilter.partial('name'),
        AllowedFilter.operator('price', ['gte', 'lte']),
        AllowedFilter.scope('popular'),
        AllowedFilter.callback('custom', (builder, value) => {
          callbackArgs = [value]
          return builder.where('tier', '=', value)
        }),
      ])
      .allowedSorts([AllowedSort.field('created_at'), 'name'])
      .allowedIncludes([AllowedInclude.relationship('author'), 'comments.user'])
      .allowedFields({ products: ['id', 'name', 'price'] })
      .get()

    expect(rows).toEqual([{ id: 1, name: 'Pro Plan' }])
    expect(callbackArgs).toEqual(['vip'])
    expect(q.calls).toEqual([
      { op: 'whereIn', args: ['status', ['active', 'pending']] },
      { op: 'where', args: ['name', 'like', '%pro%'] },
      { op: 'where', args: ['price', '>=', 100] },
      { op: 'where', args: ['price', '<=', 500] },
      { op: 'scope:popular', args: [true] },
      { op: 'where', args: ['tier', '=', 'vip'] },
      { op: 'orderBy', args: ['created_at', 'desc'] },
      { op: 'orderBy', args: ['name', 'asc'] },
      { op: 'with', args: [['author', 'comments.user']] },
      { op: 'select', args: [['id', 'name']] },
    ])
  })

  it('applies defaultSort when no sort parameter is provided', async () => {
    const q = createMockQuery([])
    await ApiQueryBuilder.for(q, new Request('https://api.test/posts'))
      .defaultSort('-published_at', 'id')
      .get()

    expect(q.calls).toEqual([
      { op: 'orderBy', args: ['published_at', 'desc'] },
      { op: 'orderBy', args: ['id', 'asc'] },
    ])
  })

  it('throws InvalidQueryError (400) in strict mode and ignores disallowed params when strict(false)', async () => {
    const qStrict = createMockQuery([])
    const req = new Request('https://api.test/users?filter[secret]=1&sort=-password')

    try {
      await ApiQueryBuilder.for(qStrict, req)
        .allowedFilters(['status'])
        .allowedSorts(['created_at'])
        .strict(true)
        .get()
      expect.unreachable('should have thrown InvalidQueryError')
    }
    catch (err) {
      expect(err).toBeInstanceOf(InvalidQueryError)
      expect((err as InvalidQueryError).status).toBe(400)
      expect((err as InvalidQueryError).kind).toBe('filter')
      expect((err as InvalidQueryError).disallowed).toEqual(['secret'])
    }

    const qLenient = createMockQuery([])
    await ApiQueryBuilder.for(qLenient, req)
      .allowedFilters(['status'])
      .allowedSorts(['created_at'])
      .strict(false)
      .get()
    expect(qLenient.calls).toEqual([])
  })

  it('delegates paginate() and cursorPaginate() with parsed pagination params', async () => {
    const q1 = createMockQuery([{ id: 1 }])
    await ApiQueryBuilder.for(q1, '?page=3&per_page=25').paginate()
    expect(q1.calls).toEqual([
      { op: 'paginate', args: [{ limit: 25, page: 3, perPage: 25 }] },
    ])

    const q2 = createMockQuery([{ id: 1 }])
    await ApiQueryBuilder.for(q2, '?cursor=eyJpZCI6MTB9&per_page=20').cursorPaginate()
    expect(q2.calls).toEqual([
      { op: 'cursorPaginate', args: [{ limit: 20, perPage: 20, cursor: 'eyJpZCI6MTB9' }] },
    ])
  })

  it('generates OpenAPI query parameter descriptors via apiQueryOpenApiParameters()', () => {
    const params = apiQueryOpenApiParameters({
      filters: ['status', AllowedFilter.operator('price', ['gte', 'lte'])],
      sorts: ['created_at', 'price'],
      includes: ['author'],
      fields: { products: ['id', 'name'] },
      pagination: 'cursor',
    })

    const names = params.map(p => p.name)
    expect(names).toEqual([
      'filter[status]',
      'filter[price][gte]',
      'filter[price][lte]',
      'sort',
      'include',
      'fields[products]',
      'cursor',
      'per_page',
    ])
    expect(params.every(p => p.in === 'query' && p.required === false)).toBe(true)
  })
})

describe('JsonResource cursor, simple, and offset pagination', () => {
  interface UserRow { id: number, name: string }
  class UserResource extends JsonResource<UserRow> {
    toArray() {
      return { id: this.resource.id, display: this.resource.name.toUpperCase() }
    }
  }

  it('formats CursorPaginatedResourceCollection and auto-detects cursor paginators in collection()/paginate()', () => {
    const cursorResult = {
      data: [{ id: 1, name: 'ada' }, { id: 2, name: 'grace' }],
      per_page: 2,
      next_cursor: 'cur_next',
      prev_cursor: 'cur_prev',
      has_more_pages: true,
    }

    const col = UserResource.collection(cursorResult)
    expect(col).toBeInstanceOf(CursorPaginatedResourceCollection)
    expect(col.toResponse()).toEqual({
      data: [
        { id: 1, display: 'ADA' },
        { id: 2, display: 'GRACE' },
      ],
      meta: {
        per_page: 2,
        next_cursor: 'cur_next',
        prev_cursor: 'cur_prev',
        has_more_pages: true,
      },
      links: {
        prev: '?cursor=cur_prev',
        next: '?cursor=cur_next',
      },
    })

    const viaPaginate = UserResource.paginate(cursorResult, { baseUrl: '/api/users' })
    expect(viaPaginate).toBeInstanceOf(CursorPaginatedResourceCollection)
    expect((viaPaginate as CursorPaginatedResourceCollection<UserRow, UserResource>).links).toEqual({
      prev: '/api/users?cursor=cur_prev',
      next: '/api/users?cursor=cur_next',
    })
  })

  it('formats SimplePaginatedResourceCollection and auto-detects simple and offset paginators', () => {
    const simpleResult = {
      data: [{ id: 3, name: 'linus' }],
      current_page: 2,
      per_page: 1,
      has_more_pages: true,
    }
    const simpleCol = UserResource.collection(simpleResult)
    expect(simpleCol).toBeInstanceOf(SimplePaginatedResourceCollection)
    expect(simpleCol.toResponse()).toEqual({
      data: [{ id: 3, display: 'LINUS' }],
      meta: {
        current_page: 2,
        per_page: 1,
        from: 2,
        to: 2,
        has_more_pages: true,
      },
      links: {
        prev: '?page=1',
        next: '?page=3',
      },
    })

    const offsetResult = {
      data: [{ id: 1, name: 'ada' }],
      meta: { current_page: 1, from: 1, last_page: 3, per_page: 1, to: 1, total: 3 },
      links: { first: '?page=1', last: '?page=3', prev: null, next: '?page=2' },
    }
    const offsetCol = UserResource.collection(offsetResult)
    expect(offsetCol).toBeInstanceOf(PaginatedResourceCollection)
    expect(offsetCol.toResponse().meta.total).toBe(3)
  })
})

describe('OpenAPI Deprecation Metadata', () => {
  it('emits deprecated: true, x-sunset, and x-successor-version on deprecated operations', () => {
    const op: any = {
      summary: 'Legacy endpoint',
      operationId: 'legacy_get',
      responses: { 200: { description: 'OK' } },
    }
    applyOperationDeprecation(op, {
      deprecated: true,
      sunsetHttpDate: 'Tue, 01 Jun 2027 00:00:00 GMT',
      successor: '/v2/widgets',
    })

    expect(op.deprecated).toBe(true)
    expect(op['x-sunset']).toBe('Tue, 01 Jun 2027 00:00:00 GMT')
    expect(op['x-successor-version']).toBe('/v2/widgets')
  })
})
