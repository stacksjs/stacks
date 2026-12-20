import { describe, expect, test } from 'bun:test'
import { trailingTwelveMonthsStart } from '../src/payments/fetch'

describe('trailingTwelveMonthsStart', () => {
  test('starts on the first of the month eleven months back', () => {
    expect(trailingTwelveMonthsStart(new Date('2026-12-15T12:00:00Z')).toISOString()).toBe('2026-01-01T00:00:00.000Z')
  })

  test('the end of a long month does not overflow past a short one', () => {
    // May 31 minus eleven months is June: setMonth() made it July 1.
    expect(trailingTwelveMonthsStart(new Date('2026-05-31T12:00:00Z')).toISOString()).toBe('2025-06-01T00:00:00.000Z')
  })

  test('crosses the year boundary', () => {
    expect(trailingTwelveMonthsStart(new Date('2026-03-31T23:00:00Z')).toISOString()).toBe('2025-04-01T00:00:00.000Z')
  })
})
