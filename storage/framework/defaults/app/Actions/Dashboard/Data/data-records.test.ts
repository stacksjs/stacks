import { describe, expect, it } from 'bun:test'
import { createdWithinDays, dateValue, daysAgoIso, numberValue, recordWindow, textValue } from './data-records'

describe('dashboard data record shaping', () => {
  it('normalizes response values without leaking arbitrary objects', () => {
    expect(textValue(null, 'fallback')).toBe('fallback')
    expect(textValue('  active  ')).toBe('active')
    expect(numberValue('12')).toBe(12)
    expect(numberValue('invalid')).toBe(0)
    expect(dateValue('invalid')).toBe('')
  })

  it('computes recent records from their real timestamps', () => {
    const now = Date.parse('2026-07-29T12:00:00.000Z')
    expect(createdWithinDays('2026-07-28T12:00:00.000Z', 7, now)).toBe(true)
    expect(createdWithinDays('2026-07-01T12:00:00.000Z', 7, now)).toBe(false)
    expect(daysAgoIso(7, now)).toBe('2026-07-22T12:00:00.000Z')
  })
})

it('counts this week from Monday and this month from the first, through now in UTC', () => {
  const now = Date.parse('2026-01-04T20:00:00Z')
  expect(recordWindow('week', now)).toEqual(['2025-12-29T00:00:00.000', '2026-01-04T20:00:00.000'])
  expect(recordWindow('month', now)).toEqual(['2026-01-01T00:00:00.000', '2026-01-04T20:00:00.000'])
})

it('keeps millisecond timestamps and excludes records dated in the future', () => {
  const instant = new Date('2026-01-04T20:00:00.789Z')
  expect(dateValue(instant)).toBe('2026-01-04T20:00:00.789Z')
  expect(dateValue('2026-01-04 20:00:00')).toBe('2026-01-04T20:00:00.000Z')
  expect(createdWithinDays('2026-01-04T20:00:01', 1, instant.getTime())).toBe(false)
})
