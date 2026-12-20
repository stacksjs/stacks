import { describe, expect, test } from 'bun:test'
import { utcDayKey, utcHourOf } from '../src/waitlists/time-buckets'

describe('waitlist time buckets', () => {
  test('SQL text, ISO strings and Date objects land in the same UTC day', () => {
    expect(utcDayKey('2026-03-04 18:30:00')).toBe('2026-03-04')
    expect(utcDayKey('2026-03-04T18:30:00.000Z')).toBe('2026-03-04')
    expect(utcDayKey(new Date(Date.UTC(2026, 2, 4, 18, 30)))).toBe('2026-03-04')
  })

  test('two entries on one day share a bucket instead of one bucket per second', () => {
    expect(utcDayKey('2026-03-04 09:00:00')).toBe(utcDayKey('2026-03-04 21:15:42'))
  })

  test('the hour is read from the timestamp, in UTC', () => {
    expect(utcHourOf('2026-03-04 18:30:00')).toBe(18)
    expect(utcHourOf('2026-03-04T00:05:00Z')).toBe(0)
    expect(utcHourOf(new Date(Date.UTC(2026, 2, 4, 7)))).toBe(7)
  })

  test('missing or unparseable values have no bucket', () => {
    for (const value of [null, undefined, '', 'not a date'])
      expect([utcDayKey(value), utcHourOf(value)]).toEqual([null, null])
  })
})
