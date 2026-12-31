import type { IanaTimeZone } from './zone'
import { addCalendarMonths, isTimeZone } from './calendar'
import { format } from './format'
import { zonedFormatter } from './intl'
import { parse } from './parse'
import { dateFromParts } from './parts'
import { zonedTimeToUtc, zoneOffsetMinutes } from './zone'

export type DayOfWeek = 0 | 1 | 2 | 3 | 4 | 5 | 6

type DateInput = Date | string | number | DateTime

interface FormatOptions {
  locale?: string
  tz?: IanaTimeZone
}

export interface DiffForHumansOptions {
  locale?: string
  short?: boolean
  syntax?: 'relative' | 'absolute' | 'fromNow'
}

interface ZonedParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  dayOfWeek: DayOfWeek
}

const WEEKDAY_MAP: Record<string, DayOfWeek> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

function daysInCalendarMonth(year: number, month: number): number {
  if (month === 2) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28
  }

  return [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month] ?? 30
}

function getZonedParts(date: Date, tz: string): ZonedParts {
  const parts = zonedFormatter('en-US', {
    timeZone: tz,
    year: 'numeric',
    era: 'short',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hour12: false,
  }).formatToParts(date)

  const get = (type: string) => parts.find(p => p.type === type)?.value ?? ''
  const displayedYear = Number.parseInt(get('year'), 10)
  const year = get('era') === 'BC' ? 1 - displayedYear : displayedYear
  const month = Number.parseInt(get('month'), 10)
  const day = Number.parseInt(get('day'), 10)
  let hour = Number.parseInt(get('hour'), 10)
  if (hour === 24) hour = 0
  const minute = Number.parseInt(get('minute'), 10)
  const second = Number.parseInt(get('second'), 10)
  const dayOfWeek: DayOfWeek = WEEKDAY_MAP[get('weekday')] ?? (date.getUTCDay() as DayOfWeek)

  return { year, month, day, hour, minute, second, dayOfWeek }
}

/**
 * A fluent, immutable DateTime wrapper inspired by Laravel's Carbon.
 *
 * Provides chainable date manipulation, formatting, timezone handling,
 * test-clock freezing, and comparison with zero external dependencies.
 */
/** `2024-01-15`, `2024-01-15 09:30` or `2024-01-15T09:30:00`, with no zone or offset. */
const ZONELESS_WALL_CLOCK = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?$/

export class DateTime {
  private static testNow: Date | null = null

  private readonly date: Date
  private readonly _tz?: IanaTimeZone

  constructor(date?: DateInput, formatStr?: string, tz?: IanaTimeZone) {
    if (tz !== undefined && !isTimeZone(tz)) {
      throw new RangeError(`Unknown time zone "${tz}"`)
    }

    this._tz = tz

    if (date === undefined) {
      this.date = DateTime.testNow ? new Date(DateTime.testNow.getTime()) : new Date()
    }
    else if (date instanceof DateTime) {
      this.date = new Date(date.timestamp)

      if (tz === undefined && date._tz !== undefined) {
        this._tz = date._tz
      }
    }
    else if (date instanceof Date) {
      if (!Number.isFinite(date.getTime())) throw new RangeError('Invalid date')

      this.date = new Date(date.getTime())
    }
    else if (typeof date === 'number') {
      const d = new Date(date)
      if (!Number.isFinite(d.getTime())) throw new RangeError('Invalid date')

      this.date = d
    }
    else if (formatStr) {
      this.date = parse(date, formatStr)
    }
    else if (tz !== undefined && ZONELESS_WALL_CLOCK.test(date.trim())) {
      // A date or time with no offset, given a zone, is a reading of that
      // zone's clock (as Carbon::parse($value, $tz) reads it). Parsed first,
      // '2024-01-15' in New York came out as 19:00 on the 14th on a UTC server.
      this.date = zonedTimeToUtc(date.trim(), tz)
    }
    else {
      this.date = parse(date)
    }
  }

  private cloneWithDate(nextDate: Date): DateTime {
    return new DateTime(nextDate, undefined, this._tz)
  }

  private getParts(): ZonedParts {
    if (this._tz) {
      return getZonedParts(this.date, this._tz)
    }

    return {
      year: this.date.getFullYear(),
      month: this.date.getMonth() + 1,
      day: this.date.getDate(),
      hour: this.date.getHours(),
      minute: this.date.getMinutes(),
      second: this.date.getSeconds(),
      dayOfWeek: this.date.getDay() as DayOfWeek,
    }
  }

  // ── Test clock control ───────────────────────────────

  static setTestNow(at: Date | DateTime | string | number | null): void {
    if (at === null) {
      DateTime.testNow = null
      return
    }

    if (at instanceof DateTime) {
      DateTime.testNow = new Date(at.timestamp)
      return
    }

    if (at instanceof Date) {
      if (!Number.isFinite(at.getTime())) throw new RangeError('Invalid testNow date')

      DateTime.testNow = new Date(at.getTime())
      return
    }

    if (typeof at === 'number') {
      const d = new Date(at)
      if (!Number.isFinite(d.getTime())) throw new RangeError('Invalid testNow timestamp')

      DateTime.testNow = d
      return
    }

    DateTime.testNow = parse(at)
  }

  static hasTestNow(): boolean {
    return DateTime.testNow !== null
  }

  private static currentTimestamp(): number {
    return DateTime.testNow ? DateTime.testNow.getTime() : Date.now()
  }

  // ── Factory methods ──────────────────────────────────

  static now(): DateTime {
    return new DateTime()
  }

  static create(year: number, month = 1, day = 1, hour = 0, minute = 0, second = 0): DateTime {
    return new DateTime(dateFromParts(year, month - 1, day, hour, minute, second))
  }

  static fromDate(date: Date): DateTime {
    return new DateTime(date)
  }

  static parse(dateStr: string, formatStr?: string): DateTime {
    return new DateTime(dateStr, formatStr)
  }

  // ── Timezone helpers ─────────────────────────────────

  tz(zone: IanaTimeZone): DateTime {
    if (!isTimeZone(zone)) {
      throw new RangeError(`Unknown time zone "${zone}"`)
    }

    return new DateTime(new Date(this.date.getTime()), undefined, zone)
  }

  utc(): DateTime {
    return this.tz('UTC')
  }

  get timezone(): string {
    return this._tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  }

  offsetMinutes(): number {
    if (this._tz) {
      return zoneOffsetMinutes(this.date, this._tz)
    }
    // Avoid -0 for UTC
    const offset = -this.date.getTimezoneOffset()
    return offset === 0 ? 0 : offset
  }

  // ── Formatting ───────────────────────────────────────

  format(formatStr: string, localeOrOptions?: string | FormatOptions): string {
    if (this._tz) {
      if (localeOrOptions === undefined) {
        return format(this.date, formatStr, { tz: this._tz })
      }

      if (typeof localeOrOptions === 'string') {
        return format(this.date, formatStr, { locale: localeOrOptions, tz: this._tz })
      }

      return format(this.date, formatStr, { tz: this._tz, ...localeOrOptions })
    }

    return format(this.date, formatStr, localeOrOptions)
  }

  toDateString(): string {
    return this.format('YYYY-MM-DD')
  }

  toTimeString(): string {
    return this.format('HH:mm:ss')
  }

  toDateTimeString(): string {
    return this.format('YYYY-MM-DD HH:mm:ss')
  }

  toISOString(): string {
    return this.date.toISOString()
  }

  toString(): string {
    return this.toDateTimeString()
  }

  diffForHumans(other?: DateTime | Date, options: DiffForHumansOptions = {}): string {
    const locale = options.locale ?? 'en'
    const short = options.short ?? false
    const syntax = options.syntax ?? 'relative'
    const baseMs = other !== undefined
      ? (other instanceof DateTime ? other.timestamp : other.getTime())
      : DateTime.currentTimestamp()

    if (!Number.isFinite(baseMs)) {
      throw new RangeError('Invalid date')
    }

    const diffMs = this.date.getTime() - baseMs
    const absSeconds = Math.abs(diffMs) / 1000
    const sign = diffMs < 0 ? -1 : 1

    if (absSeconds < 1) {
      if (syntax === 'absolute') {
        return short ? '0s' : '0 seconds'
      }

      if (locale.toLowerCase().startsWith('en')) {
        return 'just now'
      }

      const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: short ? 'short' : 'long' })
      return rtf.format(0, 'second')
    }

    let unit: Intl.RelativeTimeFormatUnit
    let amount: number

    if (absSeconds < 60) {
      unit = 'second'
      amount = Math.floor(absSeconds)
    }
    else if (absSeconds < 3600) {
      unit = 'minute'
      amount = Math.floor(absSeconds / 60)
    }
    else if (absSeconds < 86400) {
      unit = 'hour'
      amount = Math.floor(absSeconds / 3600)
    }
    else if (absSeconds < 7 * 86400) {
      unit = 'day'
      amount = Math.floor(absSeconds / 86400)
    }
    else if (absSeconds < 30 * 86400) {
      unit = 'week'
      amount = Math.floor(absSeconds / (7 * 86400))
    }
    else if (absSeconds < 365 * 86400) {
      unit = 'month'
      amount = Math.floor(absSeconds / (30 * 86400))
    }
    else {
      unit = 'year'
      amount = Math.floor(absSeconds / (365 * 86400))
    }

    if (syntax === 'absolute') {
      const style = short ? 'short' : 'long'
      const nf = new Intl.NumberFormat(locale, {
        style: 'unit',
        unit,
        unitDisplay: style,
      })
      return nf.format(amount)
    }

    const rtf = new Intl.RelativeTimeFormat(locale, {
      numeric: 'always',
      style: short ? 'short' : 'long',
    })
    return rtf.format(sign * amount, unit)
  }

  // ── Getters ──────────────────────────────────────────

  get year(): number { return this.getParts().year }
  get month(): number { return this.getParts().month }
  get day(): number { return this.getParts().day }
  get hour(): number { return this.getParts().hour }
  get minute(): number { return this.getParts().minute }
  get second(): number { return this.getParts().second }
  get dayOfWeek(): DayOfWeek { return this.getParts().dayOfWeek }
  get timestamp(): number { return this.date.getTime() }

  private fromZonedParts(
    year: number,
    month: number,
    day: number,
    hour: number,
    minute: number,
    second: number,
    ms = this.date.getUTCMilliseconds(),
  ): DateTime {
    const tz = this._tz!
    const norm = dateFromParts(year, month - 1, day, hour, minute, second, ms, true)
    const pad2 = (n: number) => String(n).padStart(2, '0')
    const iso = `${String(norm.getUTCFullYear()).padStart(4, '0')}-${pad2(norm.getUTCMonth() + 1)}-${pad2(norm.getUTCDate())}T${pad2(norm.getUTCHours())}:${pad2(norm.getUTCMinutes())}:${pad2(norm.getUTCSeconds())}`
    // An hour the clocks repeat has two instants. Keep the one on this date's
    // side of the change: `startOfHour()` of the second 1:30 is the second 1:00,
    // not the first, an hour before it.
    const remMs = norm.getUTCMilliseconds()
    const offset = zoneOffsetMinutes(this.date, tz)
    const sameSide = new Date(norm.getTime() - remMs - offset * 60_000)
    const utcDate = zoneOffsetMinutes(sameSide, tz) === offset ? sameSide : zonedTimeToUtc(iso, tz)
    return this.cloneWithDate(remMs === 0 ? utcDate : new Date(utcDate.getTime() + remMs))
  }

  // ── Setters (return new instance) ────────────────────

  setYear(year: number): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      return this.fromZonedParts(year, p.month, p.day, p.hour, p.minute, p.second)
    }

    const d = new Date(this.date)
    if (this._tz === 'UTC') d.setUTCFullYear(year)
    else d.setFullYear(year)
    return this.cloneWithDate(d)
  }

  setMonth(month: number): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      return this.fromZonedParts(p.year, month, p.day, p.hour, p.minute, p.second)
    }

    const d = new Date(this.date)
    if (this._tz === 'UTC') d.setUTCMonth(month - 1)
    else d.setMonth(month - 1)
    return this.cloneWithDate(d)
  }

  setDay(day: number): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      return this.fromZonedParts(p.year, p.month, day, p.hour, p.minute, p.second)
    }

    const d = new Date(this.date)
    if (this._tz === 'UTC') d.setUTCDate(day)
    else d.setDate(day)
    return this.cloneWithDate(d)
  }

  setHour(hour: number): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      return this.fromZonedParts(p.year, p.month, p.day, hour, p.minute, p.second)
    }

    const d = new Date(this.date)
    if (this._tz === 'UTC') d.setUTCHours(hour)
    else d.setHours(hour)
    return this.cloneWithDate(d)
  }

  setMinute(minute: number): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      return this.fromZonedParts(p.year, p.month, p.day, p.hour, minute, p.second)
    }

    const d = new Date(this.date)
    if (this._tz === 'UTC') d.setUTCMinutes(minute)
    else d.setMinutes(minute)
    return this.cloneWithDate(d)
  }

  setSecond(second: number): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      return this.fromZonedParts(p.year, p.month, p.day, p.hour, p.minute, second)
    }

    const d = new Date(this.date)
    if (this._tz === 'UTC') d.setUTCSeconds(second)
    else d.setSeconds(second)
    return this.cloneWithDate(d)
  }

  // ── Manipulation (return new instance) ───────────────

  addMilliseconds(n: number): DateTime {
    return this.cloneWithDate(new Date(this.date.getTime() + n))
  }

  addSeconds(n: number): DateTime {
    return this.cloneWithDate(new Date(this.date.getTime() + n * 1000))
  }

  addMinutes(n: number): DateTime {
    return this.cloneWithDate(new Date(this.date.getTime() + n * 60000))
  }

  addHours(n: number): DateTime {
    return this.cloneWithDate(new Date(this.date.getTime() + n * 3600000))
  }

  addDays(n: number): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      return this.fromZonedParts(p.year, p.month, p.day + n, p.hour, p.minute, p.second)
    }

    const d = new Date(this.date)
    if (this._tz === 'UTC') d.setUTCDate(d.getUTCDate() + n)
    else d.setDate(d.getDate() + n)
    return this.cloneWithDate(d)
  }

  addWeeks(n: number): DateTime {
    return this.addDays(n * 7)
  }

  addMonths(n: number): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      const virtualUtc = dateFromParts(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, this.date.getUTCMilliseconds(), true)
      const shifted = addCalendarMonths(virtualUtc, n, { utc: true })
      return this.fromZonedParts(
        shifted.getUTCFullYear(),
        shifted.getUTCMonth() + 1,
        shifted.getUTCDate(),
        shifted.getUTCHours(),
        shifted.getUTCMinutes(),
        shifted.getUTCSeconds(),
        shifted.getUTCMilliseconds(),
      )
    }

    return this.cloneWithDate(addCalendarMonths(this.date, n, { utc: this._tz === 'UTC' }))
  }

  addMonthsNoOverflow(n: number): DateTime {
    return this.addMonths(n)
  }

  addYears(n: number): DateTime {
    return this.addMonths(n * 12)
  }

  addWeekdays(n: number): DateTime {
    if (!Number.isFinite(n)) throw new RangeError('addWeekdays expects a finite number')

    const count = Math.trunc(n)
    if (count === 0) return this.cloneWithDate(new Date(this.date))

    const step = count > 0 ? 1 : -1
    let remaining = Math.abs(count)
    let cursor: DateTime = this

    while (remaining > 0) {
      cursor = cursor.addDays(step)

      if (cursor.isWeekday()) {
        remaining--
      }
    }

    return cursor
  }

  subMilliseconds(n: number): DateTime { return this.addMilliseconds(-n) }
  subSeconds(n: number): DateTime { return this.addSeconds(-n) }
  subMinutes(n: number): DateTime { return this.addMinutes(-n) }
  subHours(n: number): DateTime { return this.addHours(-n) }
  subDays(n: number): DateTime { return this.addDays(-n) }
  subWeeks(n: number): DateTime { return this.addWeeks(-n) }
  subMonths(n: number): DateTime { return this.addMonths(-n) }
  subMonthsNoOverflow(n: number): DateTime { return this.addMonthsNoOverflow(-n) }
  subYears(n: number): DateTime { return this.addYears(-n) }
  subWeekdays(n: number): DateTime { return this.addWeekdays(-n) }

  nextWeekday(): DateTime {
    return this.addWeekdays(1)
  }

  previousWeekday(): DateTime {
    return this.subWeekdays(1)
  }

  // ── Start/End of period ──────────────────────────────

  startOfMinute(): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      return this.fromZonedParts(p.year, p.month, p.day, p.hour, p.minute, 0, 0)
    }

    const d = new Date(this.date)
    if (this._tz === 'UTC') d.setUTCSeconds(0, 0)
    else d.setSeconds(0, 0)
    return this.cloneWithDate(d)
  }

  endOfMinute(): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      return this.fromZonedParts(p.year, p.month, p.day, p.hour, p.minute, 59, 999)
    }

    const d = new Date(this.date)
    if (this._tz === 'UTC') d.setUTCSeconds(59, 999)
    else d.setSeconds(59, 999)
    return this.cloneWithDate(d)
  }

  startOfHour(): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      return this.fromZonedParts(p.year, p.month, p.day, p.hour, 0, 0, 0)
    }

    const d = new Date(this.date)
    if (this._tz === 'UTC') d.setUTCMinutes(0, 0, 0)
    else d.setMinutes(0, 0, 0)
    return this.cloneWithDate(d)
  }

  endOfHour(): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      return this.fromZonedParts(p.year, p.month, p.day, p.hour, 59, 59, 999)
    }

    const d = new Date(this.date)
    if (this._tz === 'UTC') d.setUTCMinutes(59, 59, 999)
    else d.setMinutes(59, 59, 999)
    return this.cloneWithDate(d)
  }

  startOfDay(): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      const pad2 = (n: number) => String(n).padStart(2, '0')
      const ymd = `${String(p.year).padStart(4, '0')}-${pad2(p.month)}-${pad2(p.day)}T00:00:00`
      return this.cloneWithDate(zonedTimeToUtc(ymd, this._tz))
    }

    const d = new Date(this.date)
    if (this._tz === 'UTC') d.setUTCHours(0, 0, 0, 0)
    else d.setHours(0, 0, 0, 0)
    return this.cloneWithDate(d)
  }

  endOfDay(): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      const pad2 = (n: number) => String(n).padStart(2, '0')
      const ymd = `${String(p.year).padStart(4, '0')}-${pad2(p.month)}-${pad2(p.day)}T23:59:59`
      const end = zonedTimeToUtc(ymd, this._tz)
      return this.cloneWithDate(new Date(end.getTime() + 999))
    }

    const d = new Date(this.date)
    if (this._tz === 'UTC') d.setUTCHours(23, 59, 59, 999)
    else d.setHours(23, 59, 59, 999)
    return this.cloneWithDate(d)
  }

  startOfWeek(weekStartsOn: DayOfWeek = 1): DateTime {
    const normalizedStart = ((Math.trunc(weekStartsOn) % 7) + 7) % 7
    const currentDay = this.dayOfWeek
    const diff = (currentDay - normalizedStart + 7) % 7
    return this.subDays(diff).startOfDay()
  }

  endOfWeek(weekStartsOn: DayOfWeek = 1): DateTime {
    return this.startOfWeek(weekStartsOn).addDays(6).endOfDay()
  }

  startOfMonth(): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      const pad2 = (n: number) => String(n).padStart(2, '0')
      const ymd = `${String(p.year).padStart(4, '0')}-${pad2(p.month)}-01T00:00:00`
      return this.cloneWithDate(zonedTimeToUtc(ymd, this._tz))
    }

    const d = new Date(this.date)

    if (this._tz === 'UTC') {
      d.setUTCDate(1)
      d.setUTCHours(0, 0, 0, 0)
    }
    else {
      d.setDate(1)
      d.setHours(0, 0, 0, 0)
    }

    return this.cloneWithDate(d)
  }

  endOfMonth(): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      const lastDay = daysInCalendarMonth(p.year, p.month)
      const pad2 = (n: number) => String(n).padStart(2, '0')
      const ymd = `${String(p.year).padStart(4, '0')}-${pad2(p.month)}-${pad2(lastDay)}T23:59:59`
      return this.cloneWithDate(new Date(zonedTimeToUtc(ymd, this._tz).getTime() + 999))
    }

    const utc = this._tz === 'UTC'
    const y = utc ? this.date.getUTCFullYear() : this.date.getFullYear()
    const m = utc ? this.date.getUTCMonth() : this.date.getMonth()
    const d = dateFromParts(y, m + 1, 0, 23, 59, 59, 999, utc)
    return this.cloneWithDate(d)
  }

  startOfQuarter(): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      const quarterStartMonth = Math.floor((p.month - 1) / 3) * 3 + 1
      const pad2 = (n: number) => String(n).padStart(2, '0')
      const ymd = `${String(p.year).padStart(4, '0')}-${pad2(quarterStartMonth)}-01T00:00:00`
      return this.cloneWithDate(zonedTimeToUtc(ymd, this._tz))
    }

    const utc = this._tz === 'UTC'
    const y = utc ? this.date.getUTCFullYear() : this.date.getFullYear()
    const m = utc ? this.date.getUTCMonth() : this.date.getMonth()
    const quarterStartMonth = Math.floor(m / 3) * 3
    return this.cloneWithDate(dateFromParts(y, quarterStartMonth, 1, 0, 0, 0, 0, utc))
  }

  endOfQuarter(): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      const quarterEndMonth = Math.floor((p.month - 1) / 3) * 3 + 3
      const lastDay = daysInCalendarMonth(p.year, quarterEndMonth)
      const pad2 = (n: number) => String(n).padStart(2, '0')
      const ymd = `${String(p.year).padStart(4, '0')}-${pad2(quarterEndMonth)}-${pad2(lastDay)}T23:59:59`
      return this.cloneWithDate(new Date(zonedTimeToUtc(ymd, this._tz).getTime() + 999))
    }

    const utc = this._tz === 'UTC'
    const y = utc ? this.date.getUTCFullYear() : this.date.getFullYear()
    const m = utc ? this.date.getUTCMonth() : this.date.getMonth()
    const quarterEndMonth = Math.floor(m / 3) * 3 + 3
    return this.cloneWithDate(dateFromParts(y, quarterEndMonth, 0, 23, 59, 59, 999, utc))
  }

  startOfYear(): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      const ymd = `${String(p.year).padStart(4, '0')}-01-01T00:00:00`
      return this.cloneWithDate(zonedTimeToUtc(ymd, this._tz))
    }

    const utc = this._tz === 'UTC'
    const y = utc ? this.date.getUTCFullYear() : this.date.getFullYear()
    return this.cloneWithDate(dateFromParts(y, 0, 1, 0, 0, 0, 0, utc))
  }

  endOfYear(): DateTime {
    if (this._tz && this._tz !== 'UTC') {
      const p = this.getParts()
      const ymd = `${String(p.year).padStart(4, '0')}-12-31T23:59:59`
      return this.cloneWithDate(new Date(zonedTimeToUtc(ymd, this._tz).getTime() + 999))
    }

    const utc = this._tz === 'UTC'
    const y = utc ? this.date.getUTCFullYear() : this.date.getFullYear()
    return this.cloneWithDate(dateFromParts(y, 11, 31, 23, 59, 59, 999, utc))
  }

  // ── Comparison & Predicates ──────────────────────────

  isBefore(other: DateTime | Date): boolean {
    const otherTime = other instanceof DateTime ? other.timestamp : other.getTime()
    return this.date.getTime() < otherTime
  }

  isAfter(other: DateTime | Date): boolean {
    const otherTime = other instanceof DateTime ? other.timestamp : other.getTime()
    return this.date.getTime() > otherTime
  }

  isSame(other: DateTime | Date): boolean {
    const otherTime = other instanceof DateTime ? other.timestamp : other.getTime()
    return this.date.getTime() === otherTime
  }

  private alignOther(other: DateTime | Date): DateTime {
    if (other instanceof DateTime) {
      if (this._tz !== undefined && other._tz !== this._tz)
        return other.tz(this._tz)
      if (this._tz === undefined && other._tz !== undefined)
        return new DateTime(new Date(other.timestamp))

      return other
    }

    return new DateTime(other, undefined, this._tz)
  }

  isSameDay(other: DateTime | Date): boolean {
    const p = this.getParts()
    const op = this.alignOther(other).getParts()
    return p.year === op.year && p.month === op.month && p.day === op.day
  }

  isSameMonth(other: DateTime | Date): boolean {
    const p = this.getParts()
    const op = this.alignOther(other).getParts()
    return p.year === op.year && p.month === op.month
  }

  isSameYear(other: DateTime | Date): boolean {
    const p = this.getParts()
    const op = this.alignOther(other).getParts()
    return p.year === op.year
  }

  isBetween(start: DateTime | Date, end: DateTime | Date): boolean {
    return this.isAfter(start) && this.isBefore(end)
  }

  isPast(): boolean {
    return this.date.getTime() < DateTime.currentTimestamp()
  }

  isFuture(): boolean {
    return this.date.getTime() > DateTime.currentTimestamp()
  }

  isToday(): boolean {
    const current = this._tz ? DateTime.now().tz(this._tz) : DateTime.now()
    return this.isSameDay(current)
  }

  isYesterday(): boolean {
    const current = this._tz ? DateTime.now().tz(this._tz) : DateTime.now()
    return this.isSameDay(current.subDays(1))
  }

  isTomorrow(): boolean {
    const current = this._tz ? DateTime.now().tz(this._tz) : DateTime.now()
    return this.isSameDay(current.addDays(1))
  }

  isCurrentMonth(): boolean {
    const current = this._tz ? DateTime.now().tz(this._tz) : DateTime.now()
    return this.isSameMonth(current)
  }

  isCurrentYear(): boolean {
    const current = this._tz ? DateTime.now().tz(this._tz) : DateTime.now()
    return this.isSameYear(current)
  }

  isBirthday(other?: DateTime | Date): boolean {
    const ref = other !== undefined
      ? this.alignOther(other)
      : (this._tz ? DateTime.now().tz(this._tz) : DateTime.now())
    const p = this.getParts()
    const rp = ref.getParts()
    return p.month === rp.month && p.day === rp.day
  }

  isWeekend(): boolean {
    const dow = this.dayOfWeek
    return dow === 0 || dow === 6
  }

  isWeekday(): boolean {
    return !this.isWeekend()
  }

  isSunday(): boolean { return this.dayOfWeek === 0 }
  isMonday(): boolean { return this.dayOfWeek === 1 }
  isTuesday(): boolean { return this.dayOfWeek === 2 }
  isWednesday(): boolean { return this.dayOfWeek === 3 }
  isThursday(): boolean { return this.dayOfWeek === 4 }
  isFriday(): boolean { return this.dayOfWeek === 5 }
  isSaturday(): boolean { return this.dayOfWeek === 6 }

  isLeapYear(): boolean {
    const y = this.year
    return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
  }

  // ── Difference ───────────────────────────────────────

  diffInMilliseconds(other: DateTime | Date): number {
    const otherTime = other instanceof DateTime ? other.timestamp : other.getTime()
    return this.date.getTime() - otherTime
  }

  diffInSeconds(other: DateTime | Date): number {
    const otherTime = other instanceof DateTime ? other.timestamp : other.getTime()
    const val = Math.trunc((this.date.getTime() - otherTime) / 1000)
    return val === 0 ? 0 : val
  }

  diffInMinutes(other: DateTime | Date): number {
    const val = Math.trunc(this.diffInSeconds(other) / 60)
    return val === 0 ? 0 : val
  }

  diffInHours(other: DateTime | Date): number {
    const val = Math.trunc(this.diffInSeconds(other) / 3600)
    return val === 0 ? 0 : val
  }

  /**
   * Whole calendar days between the two, as `addDays()` counts them. A day
   * that loses an hour to daylight saving is still a day: dividing elapsed
   * seconds by 86,400 said 1 for Mar 9 to Mar 11 in New York (47 hours),
   * though `addDays(2)` lands there.
   */
  diffInDays(other: DateTime | Date): number {
    const o = this.alignOther(other)
    const p = this.getParts()
    const op = o.getParts()
    let days = Math.round((dateFromParts(p.year, p.month - 1, p.day, 0, 0, 0, 0, true).getTime()
      - dateFromParts(op.year, op.month - 1, op.day, 0, 0, 0, 0, true).getTime()) / 86_400_000)

    // Not a whole day yet when the time of day has not come round.
    if (days > 0 && this.timestamp < o.addDays(days).timestamp)
      days--
    else if (days < 0 && this.timestamp > o.addDays(days).timestamp)
      days++

    return days === 0 ? 0 : days
  }

  diffInWeeks(other: DateTime | Date): number {
    const val = Math.trunc(this.diffInDays(other) / 7)
    return val === 0 ? 0 : val
  }

  diffInMonths(other: DateTime | Date): number {
    const o = this.alignOther(other)
    const p = this.getParts()
    const op = o.getParts()
    let months = (p.year - op.year) * 12 + (p.month - op.month)

    if (months > 0) {
      const anchor = o.addMonthsNoOverflow(months)

      if (this.timestamp < anchor.timestamp) {
        months--
      }
    }
    else if (months < 0) {
      const anchor = o.addMonthsNoOverflow(months)

      if (this.timestamp > anchor.timestamp) {
        months++
      }
    }

    return months
  }

  diffInYears(other: DateTime | Date): number {
    return Math.trunc(this.diffInMonths(other) / 12)
  }

  // ── Conversion ───────────────────────────────────────

  toNativeDate(): Date {
    return new Date(this.date.getTime())
  }

  toJSON(): string {
    return this.toISOString()
  }

  valueOf(): number {
    return this.date.getTime()
  }
}

/**
 * Get the current date/time as a DateTime instance.
 * Inspired by Laravel's `now()` helper.
 */
export function now(): DateTime {
  return DateTime.now()
}
