import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import process from 'node:process'
import { formatDisplayDate, formatRssDate } from '../src/dates'

/**
 * Post dates are stored in UTC. The static blog build used to read them with
 * `new Date()` (local time for the SQL form) and print them in the build
 * machine's zone, so a build run west of UTC dated posts a day early.
 */
const originalTz = process.env.TZ

beforeAll(() => {
  process.env.TZ = 'America/Los_Angeles'
})

afterAll(() => {
  if (originalTz === undefined)
    delete process.env.TZ
  else
    process.env.TZ = originalTz
})

describe('formatDisplayDate', () => {
  test('a date-only value keeps its calendar day west of UTC', () => {
    expect(formatDisplayDate('2026-03-04')).toBe('March 4, 2026')
  })

  test('the SQL form is read as UTC', () => {
    expect(formatDisplayDate('2026-03-04 02:00:00')).toBe('March 4, 2026')
  })

  test('unparseable input is returned unchanged', () => {
    expect(formatDisplayDate('soon')).toBe('soon')
  })
})

describe('formatRssDate', () => {
  test('the SQL form becomes the matching UTC pubDate', () => {
    expect(formatRssDate('2026-03-04 02:00:00')).toBe('Wed, 04 Mar 2026 02:00:00 GMT')
  })
})
