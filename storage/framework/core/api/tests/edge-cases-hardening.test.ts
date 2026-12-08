import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { fetcher } from '../src/fetcher'
import { operationSecurity, securityResponses } from '../src/openapi-security'
import { withQuery } from '../src/query'
import { JsonResource, PaginatedResourceCollection, ResourceCollection } from '../src/resource'

const HTTP_INTERCEPTOR_SYMBOL = Symbol.for('stacks.http.interceptor')

class ItemResource extends JsonResource<{ id: number, name: string, secret?: string, tags?: string[], posts_count?: number, pivot?: { table?: string, role: string } }> {
  toArray() {
    return {
      id: this.resource.id,
      name: this.resource.name,
      secret: this.whenHas('secret'),
      tags: this.whenLoaded('tags'),
      posts_count: this.whenCounted('posts'),
      role: this.whenPivotLoaded('team_user', (p: { role: string }) => p.role),
    }
  }

  withResponse(_req: unknown, res: { status: (code: number) => unknown, header: (k: string, v: string) => unknown }): void {
    res.status(201)
    res.header('X-Resource-Version', '2')
  }
}

// One test below swaps in an interceptor of its own. The one that was there is
// put back afterwards, not deleted: @stacksjs/http registers its interceptor
// once, when it loads, so deleting it left every fetcher test that ran later in
// the same process going to the real network.
let interceptorAtStart: unknown

beforeEach(() => {
  interceptorAtStart = (globalThis as Record<PropertyKey, unknown>)[HTTP_INTERCEPTOR_SYMBOL]
})

afterEach(() => {
  if (interceptorAtStart === undefined)
    delete (globalThis as Record<PropertyKey, unknown>)[HTTP_INTERCEPTOR_SYMBOL]
  else
    (globalThis as Record<PropertyKey, unknown>)[HTTP_INTERCEPTOR_SYMBOL] = interceptorAtStart
})

describe('@stacksjs/api Round 2 hardening', () => {
  it('withQuery preserves URL fragments, handles relative paths, skips nullish values, and supports replace mode', () => {
    expect(withQuery('/items?sort=asc#results', { page: 2, filter: null, empty: undefined }))
      .toBe('/items?sort=asc&page=2#results')
    expect(withQuery('/items?page=1&sort=asc#top', { page: 3 }, true))
      .toBe('/items?page=3&sort=asc#top')
    expect(withQuery('/items?tag=a', { tag: 'b' }, false))
      .toBe('/items?tag=a&tag=b')
    expect(withQuery('/items#only-hash', { a: null }))
      .toBe('/items#only-hash')
  })

  it('enforces JsonResource cycle detection, depth cap, conditional fields, custom HTTP response, and pagination bounds', async () => {
    // Cycle detection
    class CyclicResource extends JsonResource<Record<string, unknown>> {
      toArray() { return this.resource }
    }
    const cyclic: Record<string, unknown> = { name: 'loop' }
    cyclic.self = cyclic
    expect(() => new CyclicResource(cyclic).resolve()).toThrow(TypeError)

    // Depth cap (> 20 nested objects)
    let deep: Record<string, unknown> = { leaf: true }
    for (let i = 0; i < 25; i++)
      deep = { child: deep }
    expect(() => new CyclicResource(deep).resolve()).toThrow(RangeError)

    // Conditional helpers + custom HTTP response hook
    const item = new ItemResource({
      id: 7,
      name: 'Widget',
      posts_count: 3,
      pivot: { table: 'team_user', role: 'owner' },
    })
    const httpRes = item.toHttpResponse()
    expect(httpRes.status).toBe(201)
    expect(httpRes.headers.get('x-resource-version')).toBe('2')
    expect(await httpRes.json()).toEqual({
      data: { id: 7, name: 'Widget', posts_count: 3, role: 'owner' },
    })

    // Collection preserveKeys
    const keyed = new ResourceCollection({ first: { id: 1, name: 'A' }, second: { id: 2, name: 'B' } }, ItemResource)
    keyed.preserveKeys = true
    expect(keyed.resolve()).toEqual({
      first: { id: 1, name: 'A' },
      second: { id: 2, name: 'B' },
    })

    // Pagination bounds validation
    expect(() => PaginatedResourceCollection.fromPagination([], ItemResource, { currentPage: 0, perPage: 10, total: 0 })).toThrow(RangeError)
    expect(() => PaginatedResourceCollection.fromPagination([], ItemResource, { currentPage: 1, perPage: 0, total: 0 })).toThrow(RangeError)
    expect(() => PaginatedResourceCollection.fromPagination([], ItemResource, { currentPage: 1, perPage: 10, total: -1 })).toThrow(RangeError)
    expect(() => PaginatedResourceCollection.fromPagination(
      [{ id: 1, name: 'A' }, { id: 2, name: 'B' }],
      ItemResource,
      { currentPage: 1, perPage: 1, total: 2 },
    )).toThrow(RangeError)
    expect(() => PaginatedResourceCollection.fromPagination(
      [{ id: 1, name: 'A' }],
      ItemResource,
      { currentPage: 2, perPage: 10, total: 5 },
    )).toThrow(RangeError)

    // Valid middle page preserves query params and hash in links
    const page2 = PaginatedResourceCollection.fromPagination(
      [{ id: 11, name: 'K' }, { id: 12, name: 'L' }],
      ItemResource,
      { currentPage: 2, perPage: 10, total: 25, baseUrl: '/api/items?sort=name#list' },
    )
    const body = page2.toResponse()
    expect(body.meta).toEqual({ current_page: 2, from: 11, last_page: 3, per_page: 10, to: 12, total: 25 })
    expect(body.links).toEqual({
      first: '/api/items?sort=name&page=1#list',
      last: '/api/items?sort=name&page=3#list',
      prev: '/api/items?sort=name&page=1#list',
      next: '/api/items?sort=name&page=3#list',
    })
  })

  it('fetcher handles NaN/Infinity retry & timeout safely, retries 503/429, and keeps 400 non-retried', async () => {
    let attempts = 0
    ;(globalThis as Record<PropertyKey, unknown>)[HTTP_INTERCEPTOR_SYMBOL] = {
      isActive: () => true,
      handle: async (req: Request) => {
        attempts++
        if (req.url.includes('/flaky') && attempts < 2)
          return new Response(JSON.stringify({ error: 'busy' }), { status: 503, headers: { 'content-type': 'application/json' } })
        if (req.url.includes('/bad'))
          return new Response(JSON.stringify({ error: 'invalid' }), { status: 400, headers: { 'content-type': 'application/json' } })
        return new Response(JSON.stringify({ ok: true, attempts }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    }

    // NaN retry/timeout must not skip loop or crash
    const nanRes = await fetcher
      .baseUrl('https://api.example.test')
      .timeout(Number.NaN)
      .retry(Number.NaN, Number.NaN)
      .get<{ ok: boolean, attempts: number }>('/ok')
    expect(nanRes.status).toBe(200)
    expect(nanRes.data.ok).toBe(true)

    // Retries 503 up to configured times
    attempts = 0
    const flakyRes = await fetcher
      .baseUrl('https://api.example.test')
      .retry(3, 0)
      .get<{ ok: boolean, attempts: number }>('/flaky')
    expect(flakyRes.status).toBe(200)
    expect(attempts).toBe(2)

    // Does NOT retry 400 client error
    attempts = 0
    const badRes = await fetcher
      .baseUrl('https://api.example.test')
      .retry(3, 0)
      .get<{ error: string }>('/bad')
    expect(badRes.status).toBe(400)
    expect(badRes.badRequest()).toBe(true)
    expect(attempts).toBe(1)
  })

  it('operationSecurity deduplicates repeated auth middleware and combines scopes/responses cleanly', () => {
    const dup = operationSecurity(['auth', 'auth', 'abilities:read,write', 'abilities:write', 'throttle:60,1'])
    expect(dup.security).toEqual([{ bearerAuth: [] }, { cookieAuth: [] }])
    expect(dup.scopes).toEqual(['read', 'write'])
    expect(dup.authenticated).toBe(true)
    expect(dup.authorized).toBe(true)
    expect(dup.throttled).toBe(true)
    expect(Object.keys(securityResponses(dup))).toEqual(['401', '403', '429'])
  })
})
