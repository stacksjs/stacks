import { describe, expect, test } from 'bun:test'
import {
  buildPaginationLinks,
  deserializeCursor,
  isPaginator,
  serializeCursor,
  toCursorPaginator,
  toPaginator,
  toSimplePaginator,
  withPaginationUrls,
} from '../src'

describe('@stacksjs/pagination opaque cursors & URL builders', () => {
  describe('serializeCursor / deserializeCursor', () => {
    test('returns null for null and undefined', () => {
      expect(serializeCursor(null)).toBeNull()
      expect(serializeCursor(undefined)).toBeNull()
      expect(deserializeCursor(null)).toBeNull()
      expect(deserializeCursor(undefined)).toBeNull()
    })

    test('preserves exact types for string vs number vs bigint vs Date vs tuple', () => {
      const strNum = serializeCursor('42')!
      const num = serializeCursor(42)!
      const big = serializeCursor(42n)!
      const date = new Date('2026-07-04T15:30:00.123Z')
      const dtEncoded = serializeCursor(date)!

      expect(strNum).not.toBe(num)
      expect(deserializeCursor(strNum)).toBe('42')
      expect(typeof deserializeCursor(strNum)).toBe('string')
      expect(deserializeCursor(num)).toBe(42)
      expect(typeof deserializeCursor(num)).toBe('number')
      expect(deserializeCursor(big)).toBe(42n)
      expect(typeof deserializeCursor(big)).toBe('bigint')

      const dtDecoded = deserializeCursor(dtEncoded)
      expect(dtDecoded).toBeInstanceOf(Date)
      expect((dtDecoded as Date).toISOString()).toBe('2026-07-04T15:30:00.123Z')
    })

    test('does not misparse legitimate strings starting with "[" or "{"', () => {
      const bracketString = '[1,"a"]'
      const encoded = serializeCursor(bracketString)!
      expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/)
      expect(deserializeCursor(encoded)).toBe(bracketString)
      expect(typeof deserializeCursor(encoded)).toBe('string')

      const tupleEncoded = serializeCursor([1, 'a'])!
      expect(deserializeCursor(tupleEncoded)).toEqual([1, 'a'])
    })

    test('rejects undefined, functions, symbols, and sparse holes inside tuples and objects', () => {
      // eslint-disable-next-line no-sparse-arrays
      const sparse = [1, , 3]
      const invalidValues: unknown[] = [
        [1, undefined],
        [1, () => {}],
        [1, Symbol('x')],
        sparse,
        { a: undefined },
        { a: () => {} },
        { a: Symbol('y') },
        () => {},
        Symbol('z'),
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        new Date('invalid'),
      ]

      for (const bad of invalidValues) {
        expect(() => serializeCursor(bad)).toThrow(TypeError)
      }
    })

    test('preserves objects containing $t key without colliding with internal tags', () => {
      const tricky = { $t: 'bi', v: 'not-a-bigint', extra: 1 }
      const encoded = serializeCursor(tricky)!
      expect(deserializeCursor(encoded)).toEqual(tricky)

      const trickyTwoKeys = { $t: 'bi', v: '123' }
      const encoded2 = serializeCursor(trickyTwoKeys)!
      expect(deserializeCursor(encoded2)).toEqual(trickyTwoKeys)
    })

    test('gracefully falls back to legacy raw cursors when input is not a valid envelope', () => {
      expect(deserializeCursor('legacy-id-42')).toBe('legacy-id-42')
      expect(deserializeCursor('12345')).toBe('12345')
      expect(deserializeCursor('[not-an-envelope]')).toBe('[not-an-envelope]')
      expect(deserializeCursor('not+valid+base64url===')).toBe('not+valid+base64url===')
      // Valid base64url JSON with wrong envelope version falls back untouched
      const wrongVersion = Buffer.from(JSON.stringify({ v: 99, c: 'x' })).toString('base64url')
      expect(deserializeCursor(wrongVersion)).toBe(wrongVersion)
      // Non-string values pass through
      expect(deserializeCursor(99)).toBe(99)
      expect(deserializeCursor(['a', 1])).toEqual(['a', 1])
    })
  })

  describe('isPaginator empty-data consistency', () => {
    test('enforces (data.length === 0) === (from === null)', () => {
      const nonEmpty = toPaginator({ data: ['x'], meta: { page: 1, perPage: 10, total: 1, lastPage: 1 } })
      expect(isPaginator(nonEmpty)).toBe(true)
      expect(isPaginator({ ...nonEmpty, from: null, to: null })).toBe(false)

      const empty = toPaginator({ data: [], meta: { page: 1, perPage: 10, total: 0, lastPage: 1 } })
      expect(isPaginator(empty)).toBe(true)
      expect(isPaginator({ ...empty, from: 1, to: 1 })).toBe(false)
    })
  })

  describe('buildPaginationLinks / withPaginationUrls', () => {
    test('populates path, first/last/prev/next URLs for Paginator and preserves query params', () => {
      const page2 = toPaginator({ data: ['a', 'b'], meta: { page: 2, perPage: 2, total: 6, lastPage: 3 } })
      const enriched = withPaginationUrls(page2, {
        baseUrl: 'https://example.com/api/posts?status=published',
        query: { sort: 'newest' },
      })

      expect(enriched.path).toBe('https://example.com/api/posts')
      expect(enriched.first_page_url).toBe('https://example.com/api/posts?status=published&sort=newest&page=1')
      expect(enriched.last_page_url).toBe('https://example.com/api/posts?status=published&sort=newest&page=3')
      expect(enriched.prev_page_url).toBe('https://example.com/api/posts?status=published&sort=newest&page=1')
      expect(enriched.next_page_url).toBe('https://example.com/api/posts?status=published&sort=newest&page=3')
      expect(isPaginator(enriched)).toBe(true)
      // Original paginator is not mutated
      expect(page2.path).toBeUndefined()
    })

    test('sets prev_page_url to null on page 1 and next_page_url to null on last page', () => {
      const first = toPaginator({ data: ['a'], meta: { page: 1, perPage: 2, total: 3, lastPage: 2 } })
      const firstLinks = buildPaginationLinks(first, '/items')
      expect(firstLinks).toEqual({
        path: '/items',
        first_page_url: '/items?page=1',
        last_page_url: '/items?page=2',
        prev_page_url: null,
        next_page_url: '/items?page=2',
      })

      const last = toPaginator({ data: ['b'], meta: { page: 2, perPage: 2, total: 3, lastPage: 2 } })
      const lastLinks = buildPaginationLinks(last, '/items')
      expect(lastLinks.prev_page_url).toBe('/items?page=1')
      expect(lastLinks.next_page_url).toBeNull()
    })

    test('builds links for SimplePaginator and CursorPaginator with custom param names', () => {
      const simple = toSimplePaginator({ data: [1, 2], meta: { page: 2, perPage: 2, hasMore: true } })
      const simpleWithUrls = withPaginationUrls(simple, { baseUrl: '/feed', pageParam: 'p' })
      expect(simpleWithUrls.path).toBe('/feed')
      expect(simpleWithUrls.prev_page_url).toBe('/feed?p=1')
      expect(simpleWithUrls.next_page_url).toBe('/feed?p=3')

      const cursor = toCursorPaginator({ data: [1, 2], meta: { perPage: 2, nextCursor: 20, prevCursor: 10 } })
      const cursorWithUrls = withPaginationUrls(cursor, { baseUrl: '/events?type=click', cursorParam: 'after' })
      expect(cursorWithUrls.path).toBe('/events')
      expect(cursorWithUrls.next_page_url).toBe(`/events?type=click&after=${encodeURIComponent(cursor.next_cursor!)}`)
      expect(cursorWithUrls.prev_page_url).toBe(`/events?type=click&after=${encodeURIComponent(cursor.prev_cursor!)}`)
    })
  })
})

test('stale page counts cannot hide remaining records or advertise nonexistent pages', () => {
  for (const lastPage of [0, 1, 7]) {
    const first = toPaginator({ data: [1, 2], meta: { page: 1, perPage: 2, total: 3, lastPage } })
    const linked = withPaginationUrls(first, '/items')
    expect(linked.has_more_pages).toBe(true)
    expect(linked.last_page).toBe(2)
    expect(linked.next_page_url).toBe('/items?page=2')
    expect(linked.last_page_url).toBe('/items?page=2')
  }
})

test('unsupported cursor collections cannot silently collapse into the same empty object', () => {
  expect(() => serializeCursor(new Map([['id', 1]]))).toThrow(TypeError)
  expect(() => serializeCursor([new Set([2]), 3])).toThrow(TypeError)
  const row = Object.assign(Object.create(null), { id: 4n })
  expect(deserializeCursor(serializeCursor(row))).toEqual({ id: 4n })
})

test('invalid tagged envelopes fall back to the original cursor instead of losing fields', () => {
  for (const c of [
    { $t: 'obj', v: [['id', 1], ['name']] },
    { $t: 'obj', v: [['id', 1], ['id', 2]] },
    [{ $t: 'dt', v: '2025-02-30T00:00:00.000Z' }],
    { $t: 'bi', v: '1.5' },
  ]) {
    const token = Buffer.from(JSON.stringify({ v: 1, c })).toString('base64url')
    expect(deserializeCursor(token)).toBe(token)
  }
})

test('offset and cursor links retain the target fragment after updating the query', () => {
  const page = toSimplePaginator({ data: [2], meta: { perPage: 1, page: 2, hasMore: true } })
  const links = buildPaginationLinks(page, '/posts?tag=ts&page=2#results')
  expect(links.path).toBe('/posts')
  expect(links.prev_page_url).toBe('/posts?tag=ts&page=1#results')
  expect(links.next_page_url).toBe('/posts?tag=ts&page=3#results')

  const feed = toCursorPaginator({ data: [1], meta: { perPage: 1, nextCursor: 1, prevCursor: null } })
  expect(buildPaginationLinks(feed, 'https://example.org/feed#posts').next_page_url)
    .toBe(`https://example.org/feed?cursor=${feed.next_cursor}#posts`)
})
