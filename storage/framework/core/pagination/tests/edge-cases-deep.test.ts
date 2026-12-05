import { describe, expect, test } from 'bun:test'
import {
  deserializeCursor,
  isCursorPaginator,
  isPaginator,
  isSimplePaginator,
  toCursorPaginator,
  toPaginator,
  toSimplePaginator,
} from '../src'

describe('@stacksjs/pagination deep edge cases', () => {
  describe('toPaginator boundary math & clamping', () => {
    test('computes exact 1-indexed from/to offsets across first, middle, partial-last, single-item, and empty pages', () => {
      const p1 = toPaginator({ data: ['a', 'b', 'c'], meta: { page: 1, perPage: 3, total: 8, lastPage: 3 } })
      expect(p1).toEqual({
        data: ['a', 'b', 'c'],
        current_page: 1,
        per_page: 3,
        total: 8,
        last_page: 3,
        from: 1,
        to: 3,
        has_more_pages: true,
      })

      const p2 = toPaginator({ data: ['d', 'e', 'f'], meta: { page: 2, perPage: 3, total: 8, lastPage: 3 } })
      expect(p2.from).toBe(4)
      expect(p2.to).toBe(6)
      expect(p2.has_more_pages).toBe(true)

      const p3 = toPaginator({ data: ['g', 'h'], meta: { page: 3, perPage: 3, total: 8, lastPage: 3 } })
      expect(p3.from).toBe(7)
      expect(p3.to).toBe(8)
      expect(p3.has_more_pages).toBe(false)

      const single = toPaginator({ data: ['only'], meta: { page: 1, perPage: 1, total: 1, lastPage: 1 } })
      expect(single.from).toBe(1)
      expect(single.to).toBe(1)
      expect(single.has_more_pages).toBe(false)
      expect(isPaginator(single)).toBe(true)

      const exactMultiple = toPaginator({ data: ['x', 'y'], meta: { page: 2, perPage: 2, total: 4, lastPage: 2 } })
      expect(exactMultiple.from).toBe(3)
      expect(exactMultiple.to).toBe(4)
      expect(exactMultiple.has_more_pages).toBe(false)
    })

    test('derives last_page from ceil(total / perPage) when meta.lastPage is non-finite', () => {
      const derived = toPaginator({
        data: [1, 2, 3],
        meta: { page: 1, perPage: 10, total: 25, lastPage: Number.NaN },
      })
      expect(derived.last_page).toBe(3)
      expect(derived.has_more_pages).toBe(true)

      const derivedZero = toPaginator({
        data: [],
        meta: { page: 1, perPage: 10, total: 0, lastPage: Number.POSITIVE_INFINITY },
      })
      expect(derivedZero.last_page).toBe(1)
      expect(derivedZero.has_more_pages).toBe(false)

      const derivedExact = toPaginator({
        data: [1, 2],
        meta: { page: 2, perPage: 2, total: 4, lastPage: Number.NEGATIVE_INFINITY },
      })
      expect(derivedExact.last_page).toBe(2)
      expect(derivedExact.has_more_pages).toBe(false)
    })

    test('floors fractional inputs and normalizes -0, negative, and non-finite metadata', () => {
      const p = toPaginator({
        data: ['item'],
        meta: { page: 2.99, perPage: 5.7, total: 19.8, lastPage: 4.9 },
      })
      expect(p.current_page).toBe(2)
      expect(p.per_page).toBe(5)
      expect(p.total).toBe(19)
      expect(p.last_page).toBe(4)
      expect(p.from).toBe(6)
      expect(p.to).toBe(6)
      expect(p.has_more_pages).toBe(true)
      expect(isPaginator(p)).toBe(true)

      const negZero = toPaginator({
        data: [],
        meta: { page: -0, perPage: -0, total: -0, lastPage: -0 },
      })
      expect(negZero.current_page).toBe(1)
      expect(negZero.per_page).toBe(1)
      expect(Object.is(negZero.total, 0)).toBe(true)
      expect(negZero.last_page).toBe(1)
      expect(isPaginator(negZero)).toBe(true)
    })

    test('handles large safe integer page math without losing exactness', () => {
      const p = toPaginator({
        data: ['a', 'b'],
        meta: { page: 1_000_000, perPage: 50, total: 50_000_000, lastPage: 1_000_000 },
      })
      expect(p.from).toBe(49_999_951)
      expect(p.to).toBe(49_999_952)
      expect(p.has_more_pages).toBe(false)
      expect(isPaginator(p)).toBe(true)
    })
  })

  describe('toSimplePaginator edge cases', () => {
    test('omits total property and coerces hasMore strictly to boolean', () => {
      const p = toSimplePaginator({
        data: [{ id: 1 }],
        meta: { page: 3.9, perPage: 25.1, hasMore: 1 as unknown as boolean },
      })
      expect(p).toEqual({
        data: [{ id: 1 }],
        current_page: 3,
        per_page: 25,
        has_more_pages: true,
      })
      expect('total' in p).toBe(false)
      expect(isSimplePaginator(p)).toBe(true)
      expect(isPaginator(p)).toBe(false)
      expect(isCursorPaginator(p)).toBe(false)

      const falsy = toSimplePaginator({
        data: [],
        meta: { page: Number.NEGATIVE_INFINITY, perPage: Number.POSITIVE_INFINITY, hasMore: '' as unknown as boolean },
      })
      expect(falsy.current_page).toBe(1)
      expect(falsy.per_page).toBe(1)
      expect(falsy.has_more_pages).toBe(false)
      expect(isSimplePaginator(falsy)).toBe(true)
    })
  })

  describe('toCursorPaginator serialization & adversarial inputs', () => {
    test('round-trips string cursors through opaque base64url envelopes including empty string, unicode, quotes, and JSON-like strings', () => {
      const unicodeCursor = 'cursor:日本語:🚀:"quoted",\\slash'
      const p = toCursorPaginator({
        data: [{ id: 1 }],
        meta: { perPage: 10, nextCursor: unicodeCursor, prevCursor: '' },
      })
      expect(typeof p.next_cursor).toBe('string')
      expect(p.next_cursor).toMatch(/^[A-Za-z0-9_-]+$/)
      expect(deserializeCursor(p.next_cursor)).toBe(unicodeCursor)
      expect(deserializeCursor(p.prev_cursor)).toBe('')
      expect(p.has_more_pages).toBe(true)
      expect(isCursorPaginator(p)).toBe(true)

      const emptyNext = toCursorPaginator({
        data: [],
        meta: { perPage: 10, nextCursor: '', prevCursor: null },
      })
      expect(deserializeCursor(emptyNext.next_cursor)).toBe('')
      expect(emptyNext.has_more_pages).toBe(true)
    })

    test('serializes scalar numbers, booleans, Dates, negative/zero/huge bigints, and nested composite tuples with type preservation', () => {
      const negBig = -9007199254740999123456789n
      const zeroBig = 0n
      const p1 = toCursorPaginator({
        data: [],
        meta: { perPage: 5, nextCursor: negBig, prevCursor: zeroBig },
      })
      expect(deserializeCursor(p1.next_cursor)).toBe(negBig)
      expect(deserializeCursor(p1.prev_cursor)).toBe(zeroBig)
      expect(p1.has_more_pages).toBe(true)

      const dt = new Date('2026-06-15T12:34:56.789Z')
      const p2 = toCursorPaginator({
        data: [{ id: 1 }],
        meta: {
          perPage: 5,
          nextCursor: [dt, 42, false, null, { id: 9007199254740995n }],
          prevCursor: 0,
        },
      })
      const decodedTuple = deserializeCursor(p2.next_cursor) as unknown[]
      expect(decodedTuple[0]).toBeInstanceOf(Date)
      expect((decodedTuple[0] as Date).toISOString()).toBe('2026-06-15T12:34:56.789Z')
      expect(decodedTuple.slice(1)).toEqual([
        42,
        false,
        null,
        { id: 9007199254740995n },
      ])
      expect(deserializeCursor(p2.prev_cursor)).toBe(0)
      expect(isCursorPaginator(p2)).toBe(true)

      const pBool = toCursorPaginator({
        data: [],
        meta: { perPage: 1, nextCursor: false, prevCursor: true },
      })
      expect(deserializeCursor(pBool.next_cursor)).toBe(false)
      expect(deserializeCursor(pBool.prev_cursor)).toBe(true)
      expect(pBool.has_more_pages).toBe(true)
    })

    test('rejects non-finite numbers anywhere inside cursor structures and non-JSON-serializable values', () => {
      const badCursors: unknown[] = [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        [1, Number.NaN],
        [1, Number.POSITIVE_INFINITY],
        ['ok', { score: Number.NEGATIVE_INFINITY }],
        Symbol('cursor'),
        () => 'cursor',
      ]

      for (const bad of badCursors) {
        expect(() => toCursorPaginator({
          data: [],
          meta: { perPage: 10, nextCursor: bad, prevCursor: null },
        })).toThrow(TypeError)

        expect(() => toCursorPaginator({
          data: [],
          meta: { perPage: 10, nextCursor: null, prevCursor: bad },
        })).toThrow(TypeError)
      }

      // Circular object throws TypeError from JSON.stringify
      const circular: Record<string, unknown> = { a: 1 }
      circular.self = circular
      expect(() => toCursorPaginator({
        data: [],
        meta: { perPage: 10, nextCursor: circular, prevCursor: null },
      })).toThrow(TypeError)
    })
  })

  describe('type guards adversarial & boundary validation', () => {
    test('accepts null-prototype objects with valid paginator metadata', () => {
      const full = Object.assign(Object.create(null), {
        data: [1],
        current_page: 1,
        per_page: 10,
        total: 1,
        last_page: 1,
        from: 1,
        to: 1,
        has_more_pages: false,
      })
      expect(isPaginator(full)).toBe(true)

      const simple = Object.assign(Object.create(null), {
        data: [],
        current_page: 1,
        per_page: 10,
        has_more_pages: false,
      })
      expect(isSimplePaginator(simple)).toBe(true)

      const cursor = Object.assign(Object.create(null), {
        data: [],
        per_page: 10,
        next_cursor: null,
        prev_cursor: null,
        has_more_pages: false,
      })
      expect(isCursorPaginator(cursor)).toBe(true)
    })

    test('rejects unsafe integers, negative offsets, non-boolean has_more_pages, and invalid link shapes', () => {
      const validFull = toPaginator({ data: ['a'], meta: { page: 1, perPage: 10, total: 1, lastPage: 1 } })

      // Unsafe integers beyond Number.MAX_SAFE_INTEGER
      const unsafe = Number.MAX_SAFE_INTEGER + 1
      expect(isPaginator({ ...validFull, current_page: unsafe })).toBe(false)
      expect(isPaginator({ ...validFull, per_page: unsafe })).toBe(false)
      expect(isPaginator({ ...validFull, last_page: unsafe })).toBe(false)
      expect(isPaginator({ ...validFull, total: unsafe })).toBe(false)
      expect(isPaginator({ ...validFull, from: unsafe })).toBe(false)
      expect(isPaginator({ ...validFull, to: unsafe })).toBe(false)

      // Negative / zero / float offsets
      for (const badOffset of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', undefined]) {
        expect(isPaginator({ ...validFull, from: badOffset })).toBe(false)
        expect(isPaginator({ ...validFull, to: badOffset })).toBe(false)
      }

      // Non-boolean has_more_pages
      for (const badBool of [0, 1, 'true', 'false', null, undefined]) {
        expect(isPaginator({ ...validFull, has_more_pages: badBool })).toBe(false)
      }

      // Optional link fields
      expect(isPaginator({
        ...validFull,
        prev_page_url: null,
        next_page_url: null,
        first_page_url: '/items?page=1',
        last_page_url: '/items?page=1',
        path: '/items',
      })).toBe(true)

      expect(isPaginator({ ...validFull, prev_page_url: 123 })).toBe(false)
      expect(isPaginator({ ...validFull, last_page_url: null })).toBe(false)
      expect(isPaginator({ ...validFull, last_page_url: 456 })).toBe(false)
      expect(isPaginator({ ...validFull, first_page_url: {} })).toBe(false)
      expect(isPaginator({ ...validFull, path: null })).toBe(false)
    })

    test('isSimplePaginator rejects objects with total key (even undefined or inherited via prototype)', () => {
      const withUndefinedTotal = {
        data: [],
        current_page: 1,
        per_page: 10,
        has_more_pages: false,
        total: undefined,
      }
      expect(isSimplePaginator(withUndefinedTotal)).toBe(false)

      const proto = { total: 5 }
      const inheritedTotal = Object.assign(Object.create(proto), {
        data: [],
        current_page: 1,
        per_page: 10,
        has_more_pages: false,
      })
      expect(isSimplePaginator(inheritedTotal)).toBe(false)
    })

    test('isCursorPaginator rejects undefined or non-string/non-null cursors', () => {
      const valid = toCursorPaginator({ data: [], meta: { perPage: 10, nextCursor: 'abc', prevCursor: null } })
      for (const bad of [undefined, 0, 123, false, {}, []]) {
        expect(isCursorPaginator({ ...valid, next_cursor: bad })).toBe(false)
        expect(isCursorPaginator({ ...valid, prev_cursor: bad })).toBe(false)
      }
    })
  })
})
