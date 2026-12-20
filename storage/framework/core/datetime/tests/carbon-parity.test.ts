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

  test('formats mixed signs using the net clock duration', () => {
    expect(CarbonInterval.week().sub(CarbonInterval.days(2)).forHumans()).toBe('5 days')
    expect(CarbonInterval.days(0.5).sub(CarbonInterval.hours(12)).forHumans()).toBe('0 seconds')
    const hour = CarbonInterval.hour()
    expect(hour.sub(CarbonInterval.minutes(30)).forHumans()).toBe('30 minutes')
    expect(hour.sub(CarbonInterval.minutes(60)).forHumans()).toBe('0 seconds')
    expect(hour.sub(CarbonInterval.minutes(150)).forHumans()).toBe('-1 hour 30 minutes')
    expect(CarbonInterval.second().sub(CarbonInterval.milliseconds(250)).forHumans({ short: true })).toBe('750ms')
    expect(CarbonInterval.month().sub(CarbonInterval.days(30)).forHumans()).toBe('1 month -30 days')
  })

  test('applies whole days by calendar and fractional days as elapsed time across DST', () => {
    const start = new DateTime('2026-01-01T00:00:00Z').utc()
    const halfDay = CarbonInterval.fromString('0.5 days')
    expect(halfDay.applyTo(start).diffInHours(start)).toBe(12)
    expect(halfDay.invert().applyTo(start).diffInHours(start)).toBe(-12)
    expect(CarbonInterval.weeks(0.5).applyTo(start).diffInHours(start)).toBe(84)

    const spring = new DateTime('2026-03-08T05:00:00Z').tz('America/New_York')
    expect(halfDay.applyTo(spring).hour).toBe(13)
    expect(CarbonInterval.days(1.5).applyTo(spring).diffInHours(spring)).toBe(35)
    expect(() => CarbonInterval.fromString('0.5 months')).toThrow(RangeError)
    expect(() => CarbonInterval.years(0.5)).toThrow(RangeError)
  })

  test('requires a time field after the ISO duration separator', () => {
    for (const spec of ['P1DT', '-P1DT', 'P2Y3MT', 'PT']) {
      expect(() => CarbonInterval.fromString(spec)).toThrow(RangeError)
    }
    expect(CarbonInterval.fromString('P1D').totalHours()).toBe(24)
    expect(CarbonInterval.fromString('P1DT1H').totalHours()).toBe(25)
    expect(CarbonInterval.fromString('P1DT0S').totalHours()).toBe(24)
  })

  test('carries rounded ISO milliseconds into whole seconds', () => {
    const before = CarbonInterval.fromString('PT1.9994S')
    expect([before.secondsCount, before.millisecondsCount]).toEqual([1, 999])
    for (const spec of ['PT1.9995S', 'PT1.9999S']) {
      const rounded = CarbonInterval.fromString(spec)
      expect([rounded.secondsCount, rounded.millisecondsCount]).toEqual([2, 0])
      expect(rounded.forHumans()).toBe('2 seconds')
    }
    expect(CarbonInterval.fromString('-PT0.9999S').totalMilliseconds()).toBe(-1000)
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
  test('measures whole-month steps from the start, so a clamped month does not stick', () => {
    const dates = (start: string, step: string, end: string) => CarbonPeriod.create(start, step, end).toArray().map(date => date.toDateString())
    expect(dates('2024-01-31', '1 month', '2024-05-31')).toEqual(['2024-01-31', '2024-02-29', '2024-03-31', '2024-04-30', '2024-05-31'])
    expect(dates('2024-02-29', '1 year', '2028-03-01')).toEqual(['2024-02-29', '2025-02-28', '2026-02-28', '2027-02-28', '2028-02-29'])
  })

  test('uses the effective direction when inverting an already negative interval', () => {
    const step = CarbonInterval.days(-1).invert()
    expect(step.isInverted()).toBe(false)
    expect(step.forHumans()).toBe('1 day')
    expect(CarbonPeriod.create('2026-01-01', step, '2026-01-03').map(date => date.day)).toEqual([1, 2, 3])
    expect(CarbonPeriod.create('2026-01-03', step.invert(), '2026-01-01').map(date => date.day)).toEqual([3, 2, 1])
  })

  test('takes calendar steps according to actual progress, stopping on a stall or reversal', () => {
    const step = CarbonInterval.month().sub(CarbonInterval.days(30))
    expect(step.totalDays()).toBe(0)
    expect(step.isEmpty()).toBe(false)
    expect(CarbonInterval.month().equals(CarbonInterval.days(30))).toBe(false)
    expect(CarbonInterval.days(0.5).equals(CarbonInterval.hours(12))).toBe(true)
    expect(CarbonInterval.day().sub(CarbonInterval.hours(24)).isEmpty()).toBe(false)
    expect(CarbonInterval.hour().sub(CarbonInterval.minutes(60)).isEmpty()).toBe(true)
    const days = (from: string, to: string) => CarbonPeriod.create(from, step, to)
      .recurrences(6)
      .map(date => date.toDateString())
    expect(days('2026-01-01', '2026-01-03')).toEqual(['2026-01-01', '2026-01-02', '2026-01-03'])
    expect(days('2026-04-01', '2026-04-05')).toEqual(['2026-04-01'])
    expect(days('2026-02-01', '2026-01-01')).toEqual(['2026-02-01', '2026-01-30', '2026-01-29'])
  })

  test('indexes candidates independently from accepted recurrences', () => {
    const even = (date: DateTime, index: number) => {
      if (date.day > 5) throw new Error('Expected three matches by January 5')
      return index % 2 === 0
    }
    const period = CarbonPeriod.create('2026-01-01').filter(even)
    expect(period.until('2026-01-05').map(date => date.day)).toEqual([1, 3, 5])
    expect(period.recurrences(3).map(date => date.day)).toEqual([1, 3, 5])
    expect(period.excludeStartDate().recurrences(2).map(date => date.day)).toEqual([3, 5])
    expect(period.filter((date, index) => date.day === index + 1).recurrences(2).count()).toBe(2)
  })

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
