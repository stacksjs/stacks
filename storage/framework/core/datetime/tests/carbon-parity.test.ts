import { afterEach, describe, expect, test } from 'bun:test'
import {
  CarbonInterval,
  CarbonPeriod,
  DateInterval,
  DatePeriod,
  DateTime,
  now,
} from '../src'

afterEach(() => {
  DateTime.setTestNow(null)
})

describe('DateTime Carbon parity', () => {
  describe('test clock: setTestNow() & hasTestNow()', () => {
    test('freezes DateTime.now(), now(), predicates, and diffForHumans()', () => {
      expect(DateTime.hasTestNow()).toBe(false)

      const frozen = DateTime.create(2026, 6, 15, 12, 0, 0)
      DateTime.setTestNow(frozen)

      expect(DateTime.hasTestNow()).toBe(true)
      expect(DateTime.now().isSame(frozen)).toBe(true)
      expect(now().toDateTimeString()).toBe('2026-06-15 12:00:00')

      expect(frozen.isToday()).toBe(true)
      expect(frozen.subDays(1).isYesterday()).toBe(true)
      expect(frozen.addDays(1).isTomorrow()).toBe(true)
      expect(frozen.subHours(1).isPast()).toBe(true)
      expect(frozen.addHours(1).isFuture()).toBe(true)
      expect(frozen.isCurrentMonth()).toBe(true)
      expect(frozen.isCurrentYear()).toBe(true)

      expect(frozen.subDays(3).diffForHumans()).toBe('3 days ago')
      expect(frozen.addHours(2).diffForHumans()).toBe('in 2 hours')
      expect(frozen.diffForHumans()).toBe('just now')

      DateTime.setTestNow(null)
      expect(DateTime.hasTestNow()).toBe(false)
    })

    test('accepts Date, string, and timestamp number', () => {
      DateTime.setTestNow('2025-01-10T08:00:00.000Z')
      expect(DateTime.now().utc().toDateTimeString()).toBe('2025-01-10 08:00:00')

      DateTime.setTestNow(Date.UTC(2024, 0, 1, 0, 0, 0))
      expect(DateTime.now().utc().year).toBe(2024)

      expect(() => DateTime.setTestNow(Number.NaN)).toThrow(RangeError)
    })
  })

  describe('diffForHumans()', () => {
    test('formats relative, short, absolute, and localized output', () => {
      const base = DateTime.create(2026, 5, 10, 12, 0, 0)

      expect(base.diffForHumans(base)).toBe('just now')
      expect(base.subSeconds(45).diffForHumans(base)).toBe('45 seconds ago')
      expect(base.addMinutes(15).diffForHumans(base)).toBe('in 15 minutes')
      expect(base.subHours(2).diffForHumans(base)).toBe('2 hours ago')
      expect(base.subDays(3).diffForHumans(base)).toBe('3 days ago')
      expect(base.addDays(14).diffForHumans(base)).toBe('in 2 weeks')
      expect(base.subDays(65).diffForHumans(base)).toBe('2 months ago')
      expect(base.subYears(2).diffForHumans(base)).toBe('2 years ago')

      expect(base.subDays(3).diffForHumans(base, { syntax: 'absolute' })).toBe('3 days')
      expect(base.subHours(2).diffForHumans(base, { short: true })).toContain('2')
      expect(base.subDays(3).diffForHumans(base, { locale: 'es' })).toContain('3')
    })
  })

  describe('addMonthsNoOverflow / subMonthsNoOverflow', () => {
    test('clamps Jan 31 + 1 month to Feb 28 (common year) and Feb 29 (leap year)', () => {
      const jan31Common = DateTime.create(2025, 1, 31, 14, 30, 0)
      expect(jan31Common.addMonthsNoOverflow(1).toDateString()).toBe('2025-02-28')

      const jan31Leap = DateTime.create(2024, 1, 31, 14, 30, 0)
      expect(jan31Leap.addMonthsNoOverflow(1).toDateString()).toBe('2024-02-29')

      const mar31 = DateTime.create(2025, 3, 31)
      expect(mar31.subMonthsNoOverflow(1).toDateString()).toBe('2025-02-28')
    })
  })

  describe('weekday navigation', () => {
    test('addWeekdays, subWeekdays, nextWeekday, previousWeekday skip weekends', () => {
      // 2026-01-02 is Friday
      const fri = DateTime.create(2026, 1, 2)
      expect(fri.isFriday()).toBe(true)
      expect(fri.nextWeekday().toDateString()).toBe('2026-01-05') // Monday
      expect(fri.addWeekdays(3).toDateString()).toBe('2026-01-07') // Wednesday

      const mon = DateTime.create(2026, 1, 5)
      expect(mon.isMonday()).toBe(true)
      expect(mon.previousWeekday().toDateString()).toBe('2026-01-02') // Friday
      expect(mon.subWeekdays(2).toDateString()).toBe('2026-01-01') // Thursday

      // Saturday -> nextWeekday is Monday, previousWeekday is Friday
      const sat = DateTime.create(2026, 1, 3)
      expect(sat.isSaturday()).toBe(true)
      expect(sat.isWeekend()).toBe(true)
      expect(sat.isWeekday()).toBe(false)
      expect(sat.nextWeekday().toDateString()).toBe('2026-01-05')
      expect(sat.previousWeekday().toDateString()).toBe('2026-01-02')
    })
  })

  describe('period boundaries', () => {
    test('startOfWeek/endOfWeek, startOfQuarter/endOfQuarter, startOfHour/endOfHour, startOfMinute/endOfMinute', () => {
      // Wednesday, May 13, 2026 14:35:22
      const wed = DateTime.create(2026, 5, 13, 14, 35, 22)

      // ISO week (Monday start default)
      expect(wed.startOfWeek().toDateTimeString()).toBe('2026-05-11 00:00:00')
      expect(wed.endOfWeek().toDateTimeString()).toBe('2026-05-17 23:59:59')

      // Sunday start
      expect(wed.startOfWeek(0).toDateTimeString()).toBe('2026-05-10 00:00:00')
      expect(wed.endOfWeek(0).toDateTimeString()).toBe('2026-05-16 23:59:59')

      // Q2 (Apr 1 - Jun 30)
      expect(wed.startOfQuarter().toDateTimeString()).toBe('2026-04-01 00:00:00')
      expect(wed.endOfQuarter().toDateTimeString()).toBe('2026-06-30 23:59:59')

      expect(wed.startOfHour().toDateTimeString()).toBe('2026-05-13 14:00:00')
      expect(wed.endOfHour().toDateTimeString()).toBe('2026-05-13 14:59:59')

      expect(wed.startOfMinute().toDateTimeString()).toBe('2026-05-13 14:35:00')
      expect(wed.endOfMinute().toDateTimeString()).toBe('2026-05-13 14:35:59')
    })
  })

  describe('predicates and diffs', () => {
    test('day-of-week predicates, isBirthday, isSameMonth, isSameYear', () => {
      // 2026-01-04 is Sunday .. 2026-01-10 is Saturday
      expect(DateTime.create(2026, 1, 4).isSunday()).toBe(true)
      expect(DateTime.create(2026, 1, 5).isMonday()).toBe(true)
      expect(DateTime.create(2026, 1, 6).isTuesday()).toBe(true)
      expect(DateTime.create(2026, 1, 7).isWednesday()).toBe(true)
      expect(DateTime.create(2026, 1, 8).isThursday()).toBe(true)
      expect(DateTime.create(2026, 1, 9).isFriday()).toBe(true)
      expect(DateTime.create(2026, 1, 10).isSaturday()).toBe(true)

      const dob = DateTime.create(1990, 7, 4)
      expect(dob.isBirthday(DateTime.create(2026, 7, 4))).toBe(true)
      expect(dob.isBirthday(DateTime.create(2026, 7, 5))).toBe(false)

      const a = DateTime.create(2026, 3, 1)
      const b = DateTime.create(2026, 3, 28)
      const c = DateTime.create(2026, 4, 1)
      expect(a.isSameMonth(b)).toBe(true)
      expect(a.isSameMonth(c)).toBe(false)
      expect(a.isSameYear(c)).toBe(true)
      expect(a.isSameYear(DateTime.create(2025, 3, 1))).toBe(false)
    })

    test('diffInMilliseconds, diffInWeeks, diffInMonths, diffInYears', () => {
      const a = DateTime.create(2024, 1, 15, 0, 0, 0)
      const b = DateTime.create(2026, 4, 20, 0, 0, 0)

      expect(a.addMilliseconds(250).diffInMilliseconds(a)).toBe(250)
      expect(a.addDays(21).diffInWeeks(a)).toBe(3)
      expect(b.diffInMonths(a)).toBe(27)
      expect(a.diffInMonths(b)).toBe(-27)
      expect(b.diffInYears(a)).toBe(2)
      expect(DateTime.create(2025, 2, 10).diffInMonths(DateTime.create(2025, 1, 31))).toBe(0)
    })
  })

  describe('timezone helpers: tz(), utc(), timezone, offsetMinutes()', () => {
    test('stores display timezone immutably and formats/reads components in that zone', () => {
      const instant = DateTime.parse('2026-07-01T12:00:00.000Z')
      const utc = instant.utc()
      const ny = instant.tz('America/New_York')
      const tokyo = instant.tz('Asia/Tokyo')

      expect(utc.timezone).toBe('UTC')
      expect(utc.offsetMinutes()).toBe(0)
      expect(utc.hour).toBe(12)
      expect(utc.format('YYYY-MM-DD HH:mm')).toBe('2026-07-01 12:00')

      expect(ny.timezone).toBe('America/New_York')
      expect(ny.offsetMinutes()).toBe(-240) // EDT
      expect(ny.hour).toBe(8)
      expect(ny.toTimeString()).toBe('08:00:00')

      expect(tokyo.timezone).toBe('Asia/Tokyo')
      expect(tokyo.offsetMinutes()).toBe(540)
      expect(tokyo.hour).toBe(21)
      expect(tokyo.toDateTimeString()).toBe('2026-07-01 21:00:00')

      // Preserves tz across immutable operations
      expect(tokyo.addHours(4).timezone).toBe('Asia/Tokyo')
      expect(tokyo.addHours(4).toDateTimeString()).toBe('2026-07-02 01:00:00')

      // Same underlying instant
      expect(ny.timestamp).toBe(tokyo.timestamp)
      expect(() => instant.tz('Mars/Olympus')).toThrow(RangeError)
    })
  })
})

describe('CarbonInterval / DateInterval', () => {
  test('fluent immutable construction, totals, add, invert, and forHumans()', () => {
    expect(DateInterval).toBe(CarbonInterval)

    const d = CarbonInterval.days(2).hours(3).minutes(30)
    expect(d.daysCount).toBe(2)
    expect(d.hoursCount).toBe(3)
    expect(d.minutesCount).toBe(30)
    expect(d.totalSeconds()).toBe(2 * 86400 + 3 * 3600 + 30 * 60)
    expect(d.totalMilliseconds()).toBe(d.totalSeconds() * 1000)
    expect(d.forHumans()).toBe('2 days 3 hours 30 minutes')
    expect(d.forHumans({ short: true })).toBe('2d 3h 30m')
    expect(d.forHumans({ parts: 2, join: ', ' })).toBe('2 days, 3 hours')

    const combined = CarbonInterval.hours(1).add(CarbonInterval.minutes(30))
    expect(combined.totalMinutes()).toBe(90)

    const inverted = combined.invert()
    expect(inverted.isInverted()).toBe(true)
    expect(inverted.totalMinutes()).toBe(-90)
    expect(inverted.forHumans()).toBe('-1 hour 30 minutes')
  })

  test('fromString() parses human strings and ISO-8601 durations', () => {
    expect(CarbonInterval.fromString('1h 30m').totalSeconds()).toBe(5400)
    expect(CarbonInterval.fromString('2 days, 4 hours and 15 minutes').totalMinutes()).toBe(2 * 1440 + 4 * 60 + 15)
    expect(CarbonInterval.fromString('-45s').totalSeconds()).toBe(-45)
    expect(CarbonInterval.fromString('PT1H30M').totalSeconds()).toBe(5400)
    expect(CarbonInterval.fromString('P1DT2H').totalHours()).toBe(26)
    expect(() => CarbonInterval.fromString('')).toThrow(RangeError)
    expect(() => CarbonInterval.fromString('5 fortnights')).toThrow(RangeError)
  })
})

describe('CarbonPeriod / DatePeriod', () => {
  test('iterates inclusive ranges with custom steps, filters, exclusions, and recurrences', () => {
    expect(DatePeriod).toBe(CarbonPeriod)

    const period = CarbonPeriod.create('2026-01-01', '1 day', '2026-01-05')
    expect(period.count()).toBe(5)
    expect(period.toArray().map(d => d.toDateString())).toEqual([
      '2026-01-01',
      '2026-01-02',
      '2026-01-03',
      '2026-01-04',
      '2026-01-05',
    ])

    // excludeStartDate & excludeEndDate
    expect(period.excludeStartDate().excludeEndDate().toArray().map(d => d.toDateString())).toEqual([
      '2026-01-02',
      '2026-01-03',
      '2026-01-04',
    ])

    // Filter weekdays only (Jan 3 = Sat, Jan 4 = Sun)
    const weekdays = period.filter(d => d.isWeekday()).toArray().map(d => d.toDateString())
    expect(weekdays).toEqual(['2026-01-01', '2026-01-02', '2026-01-05'])

    // Step override & recurrences without explicit end date
    const biweekly = CarbonPeriod.create('2026-01-01')
      .step(CarbonInterval.weeks(2))
      .recurrences(3)
    expect([...biweekly].map(d => d.toDateString())).toEqual([
      '2026-01-01',
      '2026-01-15',
      '2026-01-29',
    ])

    // Unbounded period still streams lazily via iterator, guards eager toArray()
    const unbounded = CarbonPeriod.create('2026-01-01', '1 day')
    expect(() => unbounded.toArray()).toThrow(RangeError)
    expect(unbounded.first()?.toDateString()).toBe('2026-01-01')
  })
})
