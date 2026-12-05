import { describe, expect, it } from 'bun:test'
import {
  addCalendarMonths,
  addDays,
  CarbonInterval,
  CarbonPeriod,
  daysBetween,
  format,
  isCalendarDate,
  isTimeZone,
  isoInZone,
  minutesUntil,
  parse,
  startOfIsoWeek,
  todayIn,
  zonedTimeToUtc,
  zoneOffsetMinutes,
} from '../src/index'

describe('datetime — leap years, calendar arithmetic & invalid date boundaries', () => {
  it('validates leap years (2000, 2024 vs 1900, 2023) and rejects impossible calendar dates', () => {
    expect(isCalendarDate('2000-02-29')).toBe(true)
    expect(isCalendarDate('2024-02-29')).toBe(true)
    expect(isCalendarDate('1900-02-29')).toBe(false)
    expect(isCalendarDate('2023-02-29')).toBe(false)
    expect(isCalendarDate('2026-04-31')).toBe(false)
    expect(isCalendarDate('2026-2-3')).toBe(false)
    expect(isCalendarDate(null)).toBe(false)

    // addCalendarMonths clamps end-of-month across leap/non-leap years without mutating input
    const jan31 = new Date(Date.UTC(2024, 0, 31, 12, 0, 0))
    const feb29 = addCalendarMonths(jan31, 1, { utc: true })
    expect(feb29.toISOString()).toBe('2024-02-29T12:00:00.000Z')
    expect(jan31.toISOString()).toBe('2024-01-31T12:00:00.000Z')

    const feb28NonLeap = addCalendarMonths(new Date(Date.UTC(2023, 0, 31)), 1, { utc: true })
    expect(feb28NonLeap.toISOString().slice(0, 10)).toBe('2023-02-28')

    // Negative month arithmetic & century crossing
    expect(addCalendarMonths(new Date(Date.UTC(2024, 2, 31)), -1, { utc: true }).toISOString().slice(0, 10)).toBe('2024-02-29')
    expect(() => addCalendarMonths(new Date('invalid'), 1)).toThrow(RangeError)
    expect(() => addCalendarMonths(jan31, 1.5)).toThrow(RangeError)
  })

  it('handles addDays, daysBetween, startOfIsoWeek across year/leap/epoch boundaries', () => {
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29')
    expect(addDays('2023-02-28', 1)).toBe('2023-03-01')
    expect(addDays('1970-01-01', -1)).toBe('1969-12-31')
    expect(daysBetween('2024-01-01', '2025-01-01')).toBe(366)
    expect(daysBetween('2023-01-01', '2024-01-01')).toBe(365)
    expect(daysBetween('2024-05-10', '2024-05-10')).toBe(0)
    expect(daysBetween('2024-05-10', '2024-05-05')).toBe(-5)

    // 1970-01-01 was Thursday -> ISO week Monday is 1969-12-29
    expect(startOfIsoWeek('1970-01-01')).toBe('1969-12-29')
    // Sunday maps back 6 days to Monday
    expect(startOfIsoWeek('2026-01-04')).toBe('2025-12-29')
    // Monday maps to itself
    expect(startOfIsoWeek('2025-12-29')).toBe('2025-12-29')

    expect(() => addDays('2024-02-28', 0.5)).toThrow(RangeError)
    expect(() => addDays('9999-12-31', 1)).toThrow(RangeError)
  })
})

describe('datetime — DST transitions, time zones, parse & format edge cases', () => {
  it('resolves DST spring-forward gaps and fall-back repeated hours deterministically', () => {
    // New York spring-forward gap: 2026-03-08 02:30 does not exist -> resolves with EST (-05:00) = 07:30Z (03:30 EDT)
    const nyGap = zonedTimeToUtc('2026-03-08T02:30:00', 'America/New_York')
    expect(nyGap.toISOString()).toBe('2026-03-08T07:30:00.000Z')
    expect(isoInZone(nyGap, 'America/New_York')).toBe('2026-03-08T03:30:00-04:00')

    // Berlin fall-back repeated hour: 2026-10-25 02:30 happens twice -> chooses EARLIER instant (+02:00 = 00:30Z)
    const berlinRepeat = zonedTimeToUtc('2026-10-25T02:30:00', 'Europe/Berlin')
    expect(berlinRepeat.toISOString()).toBe('2026-10-25T00:30:00.000Z')
    expect(isoInZone(berlinRepeat, 'Europe/Berlin')).toBe('2026-10-25T02:30:00+02:00')

    // Rejects strings with offset already attached or invalid calendar date
    expect(() => zonedTimeToUtc('2026-10-01T20:00:00Z', 'UTC')).toThrow(TypeError)
    expect(() => zonedTimeToUtc('2023-02-29T10:00:00', 'UTC')).toThrow(RangeError)

    // Half-hour / 45-min offset zones (Asia/Kolkata +05:30, Pacific/Chatham)
    expect(zoneOffsetMinutes(new Date('2026-06-01T00:00:00Z'), 'Asia/Kolkata')).toBe(330)
    expect(isoInZone(new Date('2026-06-01T00:00:00Z'), 'Asia/Kolkata')).toBe('2026-06-01T05:30:00+05:30')

    // minutesUntil across DST fall-back (Berlin loses/gains an hour)
    expect(minutesUntil('2026-10-25', '09:00', 'Europe/Berlin', new Date('2026-10-24T22:00:00Z'))).toBe(600)
    expect(todayIn('Pacific/Auckland', new Date('2026-10-18T12:00:00Z'))).toBe('2026-10-19')
    expect(isTimeZone('UTC')).toBe(true)
    expect(isTimeZone('Mars/Olympus_Mons')).toBe(false)
    expect(isTimeZone('')).toBe(false)
  })

  it('handles parse & format with 12-hour boundaries, timezone offsets, epoch 0, and invalid inputs', () => {
    // 12:00 AM -> 00:00, 12:00 PM -> 12:00
    const midnight = parse('2026-05-01 12:00:00 AM +0000', 'YYYY-MM-DD hh:mm:ss A Z')
    expect(midnight.toISOString()).toBe('2026-05-01T00:00:00.000Z')
    const noon = parse('2026-05-01 12:00:00 PM +0000', 'YYYY-MM-DD hh:mm:ss A Z')
    expect(noon.toISOString()).toBe('2026-05-01T12:00:00.000Z')

    // Epoch 0 formatting in UTC
    expect(format(new Date(0), 'YYYY-MM-DD HH:mm:ss Z', { tz: 'UTC' })).toBe('1970-01-01 00:00:00 +0000')
    // Year < 100 preserved literally (not remapped to 1950)
    const year50 = parse('0050-06-15 08:00:00 +0000', 'YYYY-MM-DD HH:mm:ss Z')
    expect(year50.getUTCFullYear()).toBe(50)

    // Invalid inputs throw
    expect(() => parse('not-a-date')).toThrow()
    expect(() => parse('2023-02-29')).toThrow(RangeError)
    expect(() => parse('2026-01-01 25:00', 'YYYY-MM-DD HH:mm')).toThrow(RangeError)
    expect(() => parse('2026-01-01 00:00 AM', 'YYYY-MM-DD hh:mm A')).toThrow(RangeError)
    expect(() => parse('2026-01-01 +2500', 'YYYY-MM-DD Z')).toThrow(RangeError)
    expect(() => format(new Date('invalid'))).toThrow()
  })

  it('handles CarbonInterval & CarbonPeriod empty/bounded edge cases', () => {
    const iv = new CarbonInterval({ hours: 2, minutes: 30 })
    expect(iv.totalSeconds()).toBe(9000)
    expect(CarbonInterval.fromString('1h 30m').totalSeconds()).toBe(5400)
    expect(CarbonInterval.create(0, 0, 0, 1, 2, 0, 0, 0).totalSeconds()).toBe(93_600)

    const period = CarbonPeriod.create('2024-02-28', '1 day', '2024-03-01')
    const dates = [...period].map(d => format(d, 'YYYY-MM-DD'))
    expect(dates).toEqual(['2024-02-28', '2024-02-29', '2024-03-01'])
  })
})
