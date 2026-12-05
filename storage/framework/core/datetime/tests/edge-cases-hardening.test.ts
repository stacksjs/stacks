import { afterEach, describe, expect, it } from 'bun:test'
import {
  addClockMinutes,
  CarbonInterval,
  CarbonPeriod,
  DateTime,
  expandWeeklySchedule,
  localDateRange,
  localDateTime,
  localTimeSpan,
  netHoursBetween,
  parse,
  parseWeeklySchedule,
  ScheduleInputError,
  timeSpansOverlap,
  timeWindowsCover,
} from '../src/index'

afterEach(() => {
  DateTime.setTestNow(null)
})

describe('datetime hardening — leap years, month-end clamping, ISO parsing & Invalid Date propagation', () => {
  it('clamps Feb 29 + 1 year and Jan 31 + 1 month cleanly without rolling into March', () => {
    const leapDay = DateTime.parse('2024-02-29T12:00:00Z').utc()
    expect(leapDay.isLeapYear()).toBe(true)
    expect(leapDay.addYears(1).toDateString()).toBe('2025-02-28')
    expect(leapDay.addYears(4).toDateString()).toBe('2028-02-29')
    expect(leapDay.subYears(4).toDateString()).toBe('2020-02-29')

    // 1900 is NOT a leap year; 2000 IS a leap year
    expect(DateTime.parse('1900-01-01T00:00:00Z').utc().isLeapYear()).toBe(false)
    expect(DateTime.parse('2000-01-01T00:00:00Z').utc().isLeapYear()).toBe(true)

    const jan31 = DateTime.parse('2023-01-31T15:30:00Z').utc()
    expect(jan31.addMonths(1).toDateString()).toBe('2023-02-28')
    expect(DateTime.parse('2024-01-31T15:30:00Z').utc().addMonths(1).toDateString()).toBe('2024-02-29')
  })

  it('rejects impossible ISO-8601 dates with time components instead of rolling them over', () => {
    expect(() => parse('2024-02-30T12:00:00Z')).toThrow(RangeError)
    expect(() => parse('2023-02-29T00:00:00Z')).toThrow(RangeError)
    expect(() => parse('1900-02-29T10:00:00+00:00')).toThrow(RangeError)
    expect(() => parse('2026-04-31 08:00:00')).toThrow(RangeError)
    expect(parse('2024-02-29T12:00:00Z').toISOString()).toBe('2024-02-29T12:00:00.000Z')
  })

  it('guards Invalid Date, NaN, and Infinity across DateTime construction, addWeekdays, and diffForHumans', () => {
    expect(() => new DateTime(new Date('invalid'))).toThrow(RangeError)
    expect(() => new DateTime(Number.NaN)).toThrow(RangeError)
    expect(() => new DateTime(Number.POSITIVE_INFINITY)).toThrow(RangeError)
    expect(() => DateTime.setTestNow(new Date('invalid'))).toThrow(RangeError)
    expect(() => DateTime.setTestNow(Number.NaN)).toThrow(RangeError)

    const dt = DateTime.parse('2026-05-01T12:00:00Z').utc() // Friday
    expect(() => dt.addWeekdays(Number.POSITIVE_INFINITY)).toThrow(RangeError)
    expect(() => dt.addWeekdays(Number.NEGATIVE_INFINITY)).toThrow(RangeError)
    expect(() => dt.addWeekdays(Number.NaN)).toThrow(RangeError)
    // Friday + 1 weekday -> Monday; Monday - 1 weekday -> Friday
    expect(dt.addWeekdays(1).toDateString()).toBe('2026-05-04')
    expect(dt.addWeekdays(1).subWeekdays(1).toDateString()).toBe('2026-05-01')

    expect(() => dt.diffForHumans(new Date('invalid'))).toThrow(RangeError)
    expect(dt.diffForHumans(dt)).toBe('just now')
    expect(dt.diffForHumans(dt, { syntax: 'absolute', short: true })).toBe('0s')
    expect(dt.addHours(2).diffForHumans(dt)).toBe('in 2 hours')
    expect(dt.subDays(3).diffForHumans(dt)).toBe('3 days ago')
  })
})

describe('datetime hardening — timezone-aware startOf/endOf, DST boundaries, CarbonInterval & schedule', () => {
  it('computes startOfMonth, endOfMonth, startOfQuarter, endOfQuarter, startOfYear, endOfYear in the target timezone', () => {
    // 2026-03-01T02:00:00Z is 2026-03-01 11:00 JST in Asia/Tokyo (March, Q1),
    // but 2026-02-28 21:00 EST in America/New_York (February, Q1).
    const tokyo = DateTime.parse('2026-03-01T02:00:00Z').tz('Asia/Tokyo')
    expect(tokyo.startOfMonth().toDateTimeString()).toBe('2026-03-01 00:00:00')
    expect(tokyo.endOfMonth().toDateTimeString()).toBe('2026-03-31 23:59:59')
    expect(tokyo.startOfQuarter().toDateTimeString()).toBe('2026-01-01 00:00:00')
    expect(tokyo.endOfQuarter().toDateTimeString()).toBe('2026-03-31 23:59:59')
    expect(tokyo.startOfYear().toDateTimeString()).toBe('2026-01-01 00:00:00')
    expect(tokyo.endOfYear().toDateTimeString()).toBe('2026-12-31 23:59:59')

    const ny = DateTime.parse('2026-03-01T02:00:00Z').tz('America/New_York')
    expect(ny.startOfMonth().toDateTimeString()).toBe('2026-02-01 00:00:00')
    expect(ny.endOfMonth().toDateTimeString()).toBe('2026-02-28 23:59:59')

    // Leap year February in a non-UTC timezone
    const leapBerlin = DateTime.parse('2024-02-15T10:00:00Z').tz('Europe/Berlin')
    expect(leapBerlin.endOfMonth().toDateTimeString()).toBe('2024-02-29 23:59:59')
  })

  it('handles CarbonInterval ISO durations, inversion, subtraction, and CarbonPeriod filters/bounds', () => {
    const iso = CarbonInterval.fromString('P1Y2M3DT4H5M6.5S')
    expect(iso.yearsCount).toBe(1)
    expect(iso.monthsCount).toBe(2)
    expect(iso.daysCount).toBe(3)
    expect(iso.hoursCount).toBe(4)
    expect(iso.minutesCount).toBe(5)
    expect(iso.secondsCount).toBe(6)
    expect(iso.millisecondsCount).toBe(500)

    expect(CarbonInterval.fromString('-1h 30m').totalMinutes()).toBe(-90)
    expect(CarbonInterval.fromString('-1h 30m').forHumans({ short: true })).toBe('-1h 30m')
    expect(CarbonInterval.create().isEmpty()).toBe(true)
    expect(CarbonInterval.create().forHumans()).toBe('0 seconds')
    expect(() => CarbonInterval.fromString('')).toThrow(RangeError)
    expect(() => CarbonInterval.fromString('P')).toThrow(RangeError)
    expect(() => CarbonInterval.fromString('5 lightyears')).toThrow(RangeError)

    // Unbounded period throws on eager materializers, succeeds on first()
    const unbounded = CarbonPeriod.create('2026-01-01', '1 day')
    expect(() => unbounded.toArray()).toThrow(RangeError)
    expect(() => unbounded.count()).toThrow(RangeError)
    expect(unbounded.first()?.toDateString()).toBe('2026-01-01')

    // Backward period with excludeStart & excludeEnd
    const backward = CarbonPeriod.create('2026-01-05', '-1 day', '2026-01-01')
      .excludeStartDate()
      .excludeEndDate()
      .toArray()
    expect(backward.map(d => d.toDateString())).toEqual(['2026-01-04', '2026-01-03', '2026-01-02'])

    // Zero interval rejected
    expect(() => CarbonPeriod.create('2026-01-01', CarbonInterval.create(), '2026-01-05')).toThrow(RangeError)
    expect(() => unbounded.recurrences(-1)).toThrow(RangeError)
    expect(() => unbounded.recurrences(Number.NaN)).toThrow(RangeError)
  })

  it('handles schedule DST 23h/25h days, overnight spans, window coverage, and localDateTime fallback', () => {
    // New York spring-forward day (2026-03-08) is 23 hours long
    const springDay = localDateRange('2026-03-08', '2026-03-08', 'America/New_York')
    expect((springDay.end.getTime() - springDay.start.getTime()) / 3_600_000).toBe(23)

    // New York fall-back day (2026-11-01) is 25 hours long
    const fallDay = localDateRange('2026-11-01', '2026-11-01', 'America/New_York')
    expect((fallDay.end.getTime() - fallDay.start.getTime()) / 3_600_000).toBe(25)

    // localDateTime falls back through invalid zones to UTC
    const resolved = localDateTime(new Date('2026-06-01T12:00:00Z'), '', 'Invalid/Zone', null)
    expect(resolved).toEqual({ date: '2026-06-01', time: '12:00', timeZone: 'UTC' })
    expect(() => localDateTime(new Date('invalid'), 'UTC')).toThrow(RangeError)

    // Overnight localTimeSpan crosses midnight cleanly
    const overnight = localTimeSpan('2026-06-01', '22:00', '02:00', 'UTC')
    expect((overnight.end.getTime() - overnight.start.getTime()) / 3_600_000).toBe(4)
    expect(() => localTimeSpan('2026-06-01', '10:00', '10:00', 'UTC')).toThrow(ScheduleInputError)

    // Adjacent spans do not overlap (half-open)
    const s1 = localTimeSpan('2026-06-01', '09:00', '10:00', 'UTC')
    const s2 = localTimeSpan('2026-06-01', '10:00', '11:00', 'UTC')
    expect(timeSpansOverlap(s1, s2)).toBe(false)

    expect(timeWindowsCover([{ start_time: '09:00', end_time: '11:00' }, { start_time: '11:00', end_time: '13:00' }], '09:30', '12:30')).toBe(true)
    expect(timeWindowsCover([{ start_time: '09:00', end_time: '10:00' }, { start_time: '11:00', end_time: '12:00' }], '09:30', '11:30')).toBe(false)

    expect(() => addClockMinutes('23:30', 30)).toThrow(ScheduleInputError)
    expect(parseWeeklySchedule('{"weekdays":[1,7],"start_time":"09:00"}')).toBeNull()
    expect(expandWeeklySchedule({ weekdays: [1, 3], start_time: '09:00' }, '2026-01-05', '2026-01-07', 60)).toHaveLength(2)
    expect(netHoursBetween('2026-01-01T09:00:00Z', '2026-01-01T11:00:00Z', 30)).toBe(1.5)
    expect(netHoursBetween('2026-01-01T11:00:00Z', '2026-01-01T09:00:00Z', 0)).toBe(0)
    expect(netHoursBetween(null, '2026-01-01T09:00:00Z', 0)).toBe(0)
  })
})
