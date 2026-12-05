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

describe('@stacksjs/pagination round-2 hardening edge cases', () => {
  describe('unsafe finite integers and offset overflow clamping', () => {
    test('toPaginator clamps huge finite numbers above MAX_SAFE_INTEGER so output always satisfies isPaginator', () => {
      const huge = toPaginator({
        data: ['row'],
        meta: {
          page: 1e20,
          perPage: 1e20,
          total: Number.MAX_VALUE,
          lastPage: Number.MAX_SAFE_INTEGER + 1000,
        },
      })

      expect(huge.current_page).toBe(Number.MAX_SAFE_INTEGER)
      expect(huge.per_page).toBe(Number.MAX_SAFE_INTEGER)
      expect(huge.total).toBe(Number.MAX_SAFE_INTEGER)
      expect(huge.last_page).toBe(Number.MAX_SAFE_INTEGER)
      expect(huge.from).toBe(Number.MAX_SAFE_INTEGER)
      expect(huge.to).toBe(Number.MAX_SAFE_INTEGER)
      expect(huge.has_more_pages).toBe(false)
      expect(isPaginator(huge)).toBe(true)
    })

    test('toPaginator clamps overflowing (page - 1) * perPage + 1 offsets even when page and perPage are individually safe', () => {
      const overflow = toPaginator({
        data: ['a', 'b', 'c'],
        meta: {
          page: 100_000_000,
          perPage: 100_000_000,
          total: 100_000_000,
          lastPage: 1,
        },
      })

      expect(Number.isSafeInteger(overflow.from)).toBe(true)
      expect(Number.isSafeInteger(overflow.to)).toBe(true)
      expect(overflow.from).toBe(Number.MAX_SAFE_INTEGER)
      expect(overflow.to).toBe(Number.MAX_SAFE_INTEGER)
      expect(isPaginator(overflow)).toBe(true)
    })

    test('toSimplePaginator and toCursorPaginator clamp huge finite perPage/page values to MAX_SAFE_INTEGER', () => {
      const simple = toSimplePaginator({
        data: ['x'],
        meta: { page: Number.MAX_VALUE, perPage: 1e25, hasMore: true },
      })
      expect(simple.current_page).toBe(Number.MAX_SAFE_INTEGER)
      expect(simple.per_page).toBe(Number.MAX_SAFE_INTEGER)
      expect(isSimplePaginator(simple)).toBe(true)

      const cursor = toCursorPaginator({
        data: ['x'],
        meta: { perPage: 1e25, nextCursor: 'tok', prevCursor: null },
      })
      expect(cursor.per_page).toBe(Number.MAX_SAFE_INTEGER)
      expect(isCursorPaginator(cursor)).toBe(true)
    })

    test('toPaginator handles tiny positive floats, subnormals, and negative values cleanly', () => {
      const tiny = toPaginator({
        data: ['a'],
        meta: {
          page: Number.MIN_VALUE,
          perPage: 0.9999999,
          total: -0.5,
          lastPage: 0.1,
        },
      })
      expect(tiny.current_page).toBe(1)
      expect(tiny.per_page).toBe(1)
      expect(Object.is(tiny.total, 0)).toBe(true)
      expect(tiny.last_page).toBe(1)
      expect(tiny.from).toBe(1)
      expect(tiny.to).toBe(1)
      expect(isPaginator(tiny)).toBe(true)
    })

    test('toPaginator handles runtime undefined/null meta fields without throwing', () => {
      const coerced = toPaginator({
        data: [],
        meta: {
          page: undefined as unknown as number,
          perPage: null as unknown as number,
          total: undefined as unknown as number,
          lastPage: undefined as unknown as number,
        },
      })
      expect(coerced.current_page).toBe(1)
      expect(coerced.per_page).toBe(1)
      expect(coerced.total).toBe(0)
      expect(coerced.last_page).toBe(1)
      expect(isPaginator(coerced)).toBe(true)
    })
  })

  describe('type guards structural invariants', () => {
    test('rejects Array instances with paginator properties attached', () => {
      const arrFull = Object.assign([], {
        data: [],
        current_page: 1,
        per_page: 10,
        total: 0,
        last_page: 1,
        from: null,
        to: null,
        has_more_pages: false,
      })
      expect(isPaginator(arrFull)).toBe(false)

      const arrSimple = Object.assign([], {
        data: [],
        current_page: 1,
        per_page: 10,
        has_more_pages: false,
      })
      expect(isSimplePaginator(arrSimple)).toBe(false)

      const arrCursor = Object.assign([], {
        data: [],
        per_page: 10,
        next_cursor: null,
        prev_cursor: null,
        has_more_pages: false,
      })
      expect(isCursorPaginator(arrCursor)).toBe(false)
    })

    test('isPaginator rejects mismatched null/non-null from/to pairs and inverted ranges (from > to)', () => {
      const base = toPaginator({ data: ['a', 'b'], meta: { page: 1, perPage: 10, total: 2, lastPage: 1 } })

      expect(isPaginator({ ...base, from: 1, to: null })).toBe(false)
      expect(isPaginator({ ...base, from: null, to: 2 })).toBe(false)
      expect(isPaginator({ ...base, from: 5, to: 2 })).toBe(false)
      expect(isPaginator({ ...base, from: 5, to: 5 })).toBe(true)
      // Non-empty data cannot have null from/to; empty data must have null from/to.
      expect(isPaginator({ ...base, from: null, to: null })).toBe(false)
      expect(isPaginator({ ...base, data: [], from: null, to: null })).toBe(true)
      expect(isPaginator({ ...base, data: [], from: 1, to: 1 })).toBe(false)
    })

    test('guards reject URL fields with non-string types while accepting XSS/encoded strings as opaque URLs', () => {
      const base = toPaginator({ data: ['a'], meta: { page: 1, perPage: 10, total: 1, lastPage: 1 } })
      expect(isPaginator({
        ...base,
        path: '/items?a=1&b=2',
        prev_page_url: null,
        next_page_url: '/items?cursor=%3Cscript%3E&page=2',
        first_page_url: '/items?page=1',
        last_page_url: '/items?page=1',
      })).toBe(true)

      expect(isSimplePaginator({
        data: [],
        current_page: 1,
        per_page: 10,
        has_more_pages: false,
        next_page_url: 99,
      })).toBe(false)

      expect(isCursorPaginator({
        data: [],
        per_page: 10,
        next_cursor: null,
        prev_cursor: null,
        has_more_pages: false,
        prev_page_url: false,
      })).toBe(false)
    })
  })

  describe('cursor serialization adversarial values', () => {
    test('rejects invalid Date instances as scalar or nested tuple cursors', () => {
      const badDate = new Date('not-a-valid-date')
      expect(() => toCursorPaginator({
        data: [],
        meta: { perPage: 10, nextCursor: badDate, prevCursor: null },
      })).toThrow(TypeError)

      expect(() => toCursorPaginator({
        data: [],
        meta: { perPage: 10, nextCursor: ['2026-01-01', badDate], prevCursor: null },
      })).toThrow(TypeError)

      expect(() => toCursorPaginator({
        data: [],
        meta: { perPage: 10, nextCursor: null, prevCursor: { ts: badDate } },
      })).toThrow(TypeError)
    })

    test('serializes -0 as 0 and preserves prototype-key object cursors safely', () => {
      const protoCursor = Object.assign(Object.create(null), { constructor: 'ok', id: 42n })
      Object.defineProperty(protoCursor, '__proto__', { value: 'safe', enumerable: true, configurable: true, writable: true })
      const p = toCursorPaginator({
        data: [{ id: 1 }],
        meta: {
          perPage: 5,
          nextCursor: -0,
          prevCursor: protoCursor,
        },
      })
      expect(Object.is(deserializeCursor(p.next_cursor), 0)).toBe(true)
      const decoded = deserializeCursor(p.prev_cursor) as Record<string, unknown>
      expect(Object.getOwnPropertyDescriptor(decoded, '__proto__')?.value).toBe('safe')
      expect(decoded.constructor).toBe('ok')
      expect(decoded.id).toBe(42n)
      expect(isCursorPaginator(p)).toBe(true)
    })
  })
})
