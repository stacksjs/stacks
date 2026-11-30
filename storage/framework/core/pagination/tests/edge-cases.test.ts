import { describe, expect, test } from 'bun:test'
import { isCursorPaginator, isPaginator, isSimplePaginator, toCursorPaginator, toPaginator, toSimplePaginator } from '../src'

describe('@stacksjs/pagination adversarial edge cases', () => {
  test('toPaginator clamps invalid page, perPage, total, and lastPage values into valid Paginator bounds', () => {
    const empty = toPaginator({ data: [], meta: { total: 0, page: 1, perPage: 15, lastPage: 0 } })
    expect(empty.total).toBe(0)
    expect(empty.last_page).toBe(1)
    expect(empty.from).toBeNull()
    expect(empty.to).toBeNull()
    expect(empty.has_more_pages).toBe(false)
    expect(isPaginator(empty)).toBe(true)

    const badInputs = toPaginator({
      data: ['a', 'b'],
      meta: { total: -50, page: Number.NaN, perPage: 0, lastPage: Number.NaN },
    })
    expect(badInputs.current_page).toBe(1)
    expect(badInputs.per_page).toBe(1)
    expect(badInputs.total).toBe(0)
    expect(badInputs.last_page).toBe(1)
    expect(isPaginator(badInputs)).toBe(true)

    const infInputs = toPaginator({
      data: ['a'],
      meta: { total: Number.POSITIVE_INFINITY, page: Number.NEGATIVE_INFINITY, perPage: 2.9, lastPage: Number.POSITIVE_INFINITY },
    })
    expect(infInputs.current_page).toBe(1)
    expect(infInputs.per_page).toBe(2)
    expect(infInputs.total).toBe(0)
    expect(infInputs.last_page).toBe(1)
    expect(isPaginator(infInputs)).toBe(true)
  })

  test('toSimplePaginator and toCursorPaginator clamp non-positive, float, and non-finite metadata', () => {
    const simple = toSimplePaginator({
      data: [1, 2],
      meta: { page: -3, perPage: 0, hasMore: true },
    })
    expect(simple.current_page).toBe(1)
    expect(simple.per_page).toBe(1)
    expect(simple.has_more_pages).toBe(true)
    expect(isSimplePaginator(simple)).toBe(true)

    const simpleNaN = toSimplePaginator({
      data: [],
      meta: { page: Number.NaN, perPage: 4.8, hasMore: false },
    })
    expect(simpleNaN.current_page).toBe(1)
    expect(simpleNaN.per_page).toBe(4)
    expect(isSimplePaginator(simpleNaN)).toBe(true)

    const cursor = toCursorPaginator({
      data: [{ id: 1 }],
      meta: { perPage: -10, nextCursor: ['2026-01-01', 9007199254740993n], prevCursor: undefined },
    })
    expect(cursor.per_page).toBe(1)
    expect(cursor.prev_cursor).toBeNull()
    expect(cursor.has_more_pages).toBe(true)
    expect(isCursorPaginator(cursor)).toBe(true)
  })

  test('out-of-range page beyond last_page keeps requested current_page with empty bounds', () => {
    const p = toPaginator({ data: [], meta: { total: 30, page: 99, perPage: 10, lastPage: 3 } })
    expect(p.current_page).toBe(99)
    expect(p.last_page).toBe(3)
    expect(p.from).toBeNull()
    expect(p.to).toBeNull()
    expect(p.has_more_pages).toBe(false)
    expect(isPaginator(p)).toBe(true)
  })

  test('type guards strictly distinguish Paginator, SimplePaginator, CursorPaginator, and junk', () => {
    const full = toPaginator({ data: [1, 2], meta: { total: 2, page: 1, perPage: 10, lastPage: 1 } })
    const simple = toSimplePaginator({ data: [1, 2], meta: { page: 1, perPage: 10, hasMore: false } })
    const cursor = toCursorPaginator({ data: [1, 2], meta: { perPage: 10, nextCursor: 'abc', prevCursor: null } })

    expect(isPaginator(full)).toBe(true)
    expect(isSimplePaginator(full)).toBe(false)
    expect(isCursorPaginator(full)).toBe(false)

    expect(isSimplePaginator(simple)).toBe(true)
    expect(isPaginator(simple)).toBe(false)

    expect(isCursorPaginator(cursor)).toBe(true)
    expect(isPaginator(cursor)).toBe(false)

    for (const junk of [null, undefined, 42, 'str', [], {}, { data: 'not-array' }]) {
      expect(isPaginator(junk)).toBe(false)
      expect(isSimplePaginator(junk)).toBe(false)
      expect(isCursorPaginator(junk)).toBe(false)
    }
  })
})
