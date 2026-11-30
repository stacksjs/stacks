import { describe, expect, test } from 'bun:test'
import {
  addCalendarMonths,
  addDays,
  daysBetween,
  isCalendarDate,
  isTimeZone,
  isoInZone,
  minutesUntil,
  startOfIsoWeek,
  zonedTimeToUtc,
} from '../src'

describe('@stacksjs/datetime calendar & timezone edge cases', () => {
  test('isCalendarDate strictly rejects impossible calendar dates and non-ISO shapes', () => {
    expect(isCalendarDate('2024-02-29')).toBe(true) // leap year
    expect(isCalendarDate('2025-02-29')).toBe(false) // non-leap year
    expect(isCalendarDate('2000-02-29')).toBe(true) // divisible by 400
    expect(isCalendarDate('1900-02-29')).toBe(false) // century non-leap
    expect(isCalendarDate('2026-04-31')).toBe(false)
    expect(isCalendarDate('2026-00-10')).toBe(false)
    expect(isCalendarDate('2026-13-01')).toBe(false)
    expect(isCalendarDate('2026-01-00')).toBe(false)
    expect(isCalendarDate('2026-1-5')).toBe(false)
    expect(isCalendarDate('')).toBe(false)
    expect(isCalendarDate('2026-01-01T00:00:00Z')).toBe(false)
  })

  test('addCalendarMonths clamps month-end dates without mutating input or overflowing', () => {
    const jan31 = new Date('2026-01-31T12:00:00Z')
    const feb = addCalendarMonths(jan31, 1, { utc: true })
    expect(feb.toISOString()).toBe('2026-02-28T12:00:00.000Z')
    expect(jan31.toISOString()).toBe('2026-01-31T12:00:00.000Z') // unmutated

    expect(addCalendarMonths(new Date('2024-01-31T00:00:00Z'), 1, { utc: true }).toISOString()).toBe('2024-02-29T00:00:00.000Z')
    expect(addCalendarMonths(new Date('2024-02-29T00:00:00Z'), 12, { utc: true }).toISOString()).toBe('2025-02-28T00:00:00.000Z')
    expect(addCalendarMonths(new Date('2026-03-31T00:00:00Z'), -1, { utc: true }).toISOString()).toBe('2026-02-28T00:00:00.000Z')
    expect(addCalendarMonths(new Date('2026-01-15T00:00:00Z'), 0, { utc: true }).toISOString()).toBe('2026-01-15T00:00:00.000Z')

    expect(() => addCalendarMonths(new Date('invalid'), 1)).toThrow(RangeError)
    expect(() => addCalendarMonths(jan31, 1.5)).toThrow(RangeError)
    expect(() => addCalendarMonths(jan31, Number.NaN)).toThrow(RangeError)
  })

  test('addDays, daysBetween, and startOfIsoWeek stay exact across leap years and boundaries', () => {
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29')
    expect(addDays('2024-02-28', 2)).toBe('2024-03-01')
    expect(addDays('2025-12-31', 1)).toBe('2026-01-01')
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31')
    expect(daysBetween('2024-01-01', '2025-01-01')).toBe(366)
    expect(daysBetween('2025-01-01', '2026-01-01')).toBe(365)
    expect(daysBetween('2026-01-10', '2026-01-01')).toBe(-9)
    expect(startOfIsoWeek('2026-01-04')).toBe('2025-12-29') // Sunday rolls back into previous year
    expect(() => addDays('2026-01-01', 1.5)).toThrow(RangeError)
    expect(() => addDays('9999-12-31', 1)).toThrow(RangeError)
  })

  test('isTimeZone rejects invalid, empty, overly long, and prototype-named zone strings', () => {
    expect(isTimeZone('UTC')).toBe(true)
    expect(isTimeZone('America/New_York')).toBe(true)
    expect(isTimeZone('Asia/Tokyo')).toBe(true)
    expect(isTimeZone('')).toBe(false)
    expect(isTimeZone('   ')).toBe(false)
    expect(isTimeZone('Not/A_Zone')).toBe(false)
    expect(isTimeZone('__proto__')).toBe(false)
    expect(isTimeZone('constructor')).toBe(false)
    expect(isTimeZone('A'.repeat(100))).toBe(false)
  })

  test('zonedTimeToUtc, isoInZone, and minutesUntil handle DST spring-forward, fall-back, and offset rejection', () => {
    // Winter (EST = UTC-5) vs Summer (EDT = UTC-4) in America/New_York
    const winterUtc = zonedTimeToUtc('2026-01-15T09:00', 'America/New_York')
    expect(winterUtc.toISOString()).toBe('2026-01-15T14:00:00.000Z')
    expect(isoInZone(winterUtc, 'America/New_York')).toBe('2026-01-15T09:00:00-05:00')

    const summerUtc = zonedTimeToUtc('2026-07-15T09:00', 'America/New_York')
    expect(summerUtc.toISOString()).toBe('2026-07-15T13:00:00.000Z')
    expect(isoInZone(summerUtc, 'America/New_York')).toBe('2026-07-15T09:00:00-04:00')

    // Fall-back ambiguous hour resolves to earlier offset (RFC 5545 / Temporal compatible)
    expect(zonedTimeToUtc('2026-10-25T02:30', 'Europe/Berlin').toISOString()).toBe('2026-10-25T00:30:00.000Z')

    // Spring-forward nonexistent hour advances across the gap
    expect(zonedTimeToUtc('2026-03-29T02:30', 'Europe/Berlin').toISOString()).toBe('2026-03-29T01:30:00.000Z')

    // Strings already carrying an offset must be rejected rather than silently reinterpreted
    expect(() => zonedTimeToUtc('2026-01-15T09:00Z', 'America/New_York')).toThrow(TypeError)
    expect(() => zonedTimeToUtc('2026-02-30T09:00', 'UTC')).toThrow(RangeError)

    // minutesUntil spans a DST fall-back night using real instants (660 min, not 600)
    expect(minutesUntil('2026-10-25', '09:00', 'Europe/Berlin', new Date('2026-10-24T22:00:00Z'))).toBe(600)
  })
})
