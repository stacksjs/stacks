import type { DateTime } from './now'

export interface IntervalParts {
  years?: number
  months?: number
  weeks?: number
  days?: number
  hours?: number
  minutes?: number
  seconds?: number
  milliseconds?: number
  inverted?: boolean
}

export interface IntervalHumanOptions {
  short?: boolean
  join?: string
  parts?: number
}

export type DurationUnit =
  | 'y'
  | 'yr'
  | 'yrs'
  | 'year'
  | 'years'
  | 'mo'
  | 'mos'
  | 'month'
  | 'months'
  | 'w'
  | 'wk'
  | 'wks'
  | 'week'
  | 'weeks'
  | 'd'
  | 'day'
  | 'days'
  | 'h'
  | 'hr'
  | 'hrs'
  | 'hour'
  | 'hours'
  | 'm'
  | 'min'
  | 'mins'
  | 'minute'
  | 'minutes'
  | 's'
  | 'sec'
  | 'secs'
  | 'second'
  | 'seconds'
  | 'ms'
  | 'msec'
  | 'msecs'
  | 'millisecond'
  | 'milliseconds'

const UNIT_ALIASES: Record<DurationUnit, keyof Omit<IntervalParts, 'inverted'>> = {
  y: 'years',
  yr: 'years',
  yrs: 'years',
  year: 'years',
  years: 'years',
  mo: 'months',
  mos: 'months',
  month: 'months',
  months: 'months',
  w: 'weeks',
  wk: 'weeks',
  wks: 'weeks',
  week: 'weeks',
  weeks: 'weeks',
  d: 'days',
  day: 'days',
  days: 'days',
  h: 'hours',
  hr: 'hours',
  hrs: 'hours',
  hour: 'hours',
  hours: 'hours',
  m: 'minutes',
  min: 'minutes',
  mins: 'minutes',
  minute: 'minutes',
  minutes: 'minutes',
  s: 'seconds',
  sec: 'seconds',
  secs: 'seconds',
  second: 'seconds',
  seconds: 'seconds',
  ms: 'milliseconds',
  msec: 'milliseconds',
  msecs: 'milliseconds',
  millisecond: 'milliseconds',
  milliseconds: 'milliseconds',
}

/**
 * Duration spec accepted by `CarbonInterval.fromString()` / `CarbonPeriod`:
 * human shorthand (`'1h'`, `'2 days'`), ISO-8601 (`'PT1H30M'`), or any compound
 * duration string.
 */
// eslint-disable-next-line ts/no-empty-object-type
export type IntervalSpec =
  | `${number} ${DurationUnit}`
  | `${number}${DurationUnit}`
  | `P${string}`
  | (string & {})

const ISO_DURATION_RE = /^(-)?P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/

/**
 * Immutable duration value object inspired by Carbon's `CarbonInterval`.
 *
 * @example
 * ```ts
 * CarbonInterval.days(2).hours(3).forHumans()       // '2 days 3 hours'
 * CarbonInterval.fromString('1h 30m').totalSeconds() // 5400
 * ```
 */
export class CarbonInterval {
  readonly yearsCount: number
  readonly monthsCount: number
  readonly weeksCount: number
  readonly daysCount: number
  readonly hoursCount: number
  readonly minutesCount: number
  readonly secondsCount: number
  readonly millisecondsCount: number
  readonly inverted: boolean

  constructor(parts: IntervalParts = {}) {
    this.yearsCount = parts.years ?? 0
    this.monthsCount = parts.months ?? 0

    if (!Number.isInteger(this.yearsCount) || !Number.isInteger(this.monthsCount)) {
      throw new RangeError('CarbonInterval years and months must be whole numbers')
    }

    this.weeksCount = parts.weeks ?? 0
    this.daysCount = parts.days ?? 0
    this.hoursCount = parts.hours ?? 0
    this.minutesCount = parts.minutes ?? 0
    this.secondsCount = parts.seconds ?? 0
    this.millisecondsCount = parts.milliseconds ?? 0
    this.inverted = parts.inverted ?? false
  }

  // ── Static constructors ──────────────────────────────

  static create(
    years = 0,
    months = 0,
    weeks = 0,
    days = 0,
    hours = 0,
    minutes = 0,
    seconds = 0,
    milliseconds = 0,
  ): CarbonInterval {
    return new CarbonInterval({ years, months, weeks, days, hours, minutes, seconds, milliseconds })
  }

  static years(n: number): CarbonInterval { return new CarbonInterval({ years: n }) }
  static year(n = 1): CarbonInterval { return CarbonInterval.years(n) }
  static months(n: number): CarbonInterval { return new CarbonInterval({ months: n }) }
  static month(n = 1): CarbonInterval { return CarbonInterval.months(n) }
  static weeks(n: number): CarbonInterval { return new CarbonInterval({ weeks: n }) }
  static week(n = 1): CarbonInterval { return CarbonInterval.weeks(n) }
  static days(n: number): CarbonInterval { return new CarbonInterval({ days: n }) }
  static day(n = 1): CarbonInterval { return CarbonInterval.days(n) }
  static hours(n: number): CarbonInterval { return new CarbonInterval({ hours: n }) }
  static hour(n = 1): CarbonInterval { return CarbonInterval.hours(n) }
  static minutes(n: number): CarbonInterval { return new CarbonInterval({ minutes: n }) }
  static minute(n = 1): CarbonInterval { return CarbonInterval.minutes(n) }
  static seconds(n: number): CarbonInterval { return new CarbonInterval({ seconds: n }) }
  static second(n = 1): CarbonInterval { return CarbonInterval.seconds(n) }
  static milliseconds(n: number): CarbonInterval { return new CarbonInterval({ milliseconds: n }) }
  static millisecond(n = 1): CarbonInterval { return CarbonInterval.milliseconds(n) }

  /**
   * Parse a human duration string (`'1h 30m'`, `'2 days 4 hours'`, `'-15m'`)
   * or an ISO-8601 duration (`'P1Y2M3DT4H5M6S'`, `'PT1H30M'`).
   */
  static fromString(spec: IntervalSpec): CarbonInterval {
    const trimmed = spec.trim()
    if (!trimmed) {
      throw new RangeError('CarbonInterval.fromString expects a non-empty duration string')
    }

    // ISO-8601 duration support
    const isoMatch = ISO_DURATION_RE.exec(trimmed)

    if (isoMatch && trimmed !== 'P' && trimmed !== '-P') {
      const inverted = Boolean(isoMatch[1])
      const [whole, fraction = ''] = (isoMatch[8] ?? '0').split('.')
      // Round from the fourth decimal digit without a floating-point subtraction.
      const rounded = Math.round(Number(fraction.slice(0, 4).padEnd(4, '0')) / 10)
      const seconds = Number(whole) + Math.trunc(rounded / 1000)
      const milliseconds = rounded % 1000
      return new CarbonInterval({
        years: isoMatch[2] ? Number.parseInt(isoMatch[2], 10) : 0,
        months: isoMatch[3] ? Number.parseInt(isoMatch[3], 10) : 0,
        weeks: isoMatch[4] ? Number.parseInt(isoMatch[4], 10) : 0,
        days: isoMatch[5] ? Number.parseInt(isoMatch[5], 10) : 0,
        hours: isoMatch[6] ? Number.parseInt(isoMatch[6], 10) : 0,
        minutes: isoMatch[7] ? Number.parseInt(isoMatch[7], 10) : 0,
        seconds,
        milliseconds,
        inverted,
      })
    }

    let body = trimmed
    let inverted = false

    if (body.startsWith('-')) {
      inverted = true
      body = body.slice(1).trim()
    }
    else if (body.startsWith('+')) {
      body = body.slice(1).trim()
    }

    const parts: IntervalParts = { inverted }
    const tokenRe = /(\d+(?:\.\d+)?)\s*([a-zA-Z]+)/g
    let consumed = 0
    let matchedAny = false

    let match: RegExpExecArray | null

    while ((match = tokenRe.exec(body)) !== null) {
      // Allow only whitespace, commas, or "and" between tokens
      const between = body.slice(consumed, match.index).trim()
      if (between && between !== ',' && between.toLowerCase() !== 'and') {
        throw new RangeError(`Invalid CarbonInterval string: "${spec}"`)
      }

      consumed = match.index + match[0].length
      matchedAny = true

      const value = Number.parseFloat(match[1]!)
      const unitKey = (UNIT_ALIASES as Record<string, keyof Omit<IntervalParts, 'inverted'> | undefined>)[match[2]!.toLowerCase()]
      if (!unitKey) {
        throw new RangeError(`Unknown interval unit "${match[2]}" in "${spec}"`)
      }

      parts[unitKey] = (parts[unitKey] ?? 0) + value
    }

    const trailing = body.slice(consumed).trim()
    if (!matchedAny || trailing !== '') {
      throw new RangeError(`Invalid CarbonInterval string: "${spec}"`)
    }

    return new CarbonInterval(parts)
  }

  // ── Fluent immutable builders ────────────────────────

  private withPart(patch: Partial<IntervalParts>): CarbonInterval {
    return new CarbonInterval({
      years: this.yearsCount,
      months: this.monthsCount,
      weeks: this.weeksCount,
      days: this.daysCount,
      hours: this.hoursCount,
      minutes: this.minutesCount,
      seconds: this.secondsCount,
      milliseconds: this.millisecondsCount,
      inverted: this.inverted,
      ...patch,
    })
  }

  years(n: number): CarbonInterval { return this.withPart({ years: this.yearsCount + n }) }
  year(n = 1): CarbonInterval { return this.years(n) }
  months(n: number): CarbonInterval { return this.withPart({ months: this.monthsCount + n }) }
  month(n = 1): CarbonInterval { return this.months(n) }
  weeks(n: number): CarbonInterval { return this.withPart({ weeks: this.weeksCount + n }) }
  week(n = 1): CarbonInterval { return this.weeks(n) }
  days(n: number): CarbonInterval { return this.withPart({ days: this.daysCount + n }) }
  day(n = 1): CarbonInterval { return this.days(n) }
  hours(n: number): CarbonInterval { return this.withPart({ hours: this.hoursCount + n }) }
  hour(n = 1): CarbonInterval { return this.hours(n) }
  minutes(n: number): CarbonInterval { return this.withPart({ minutes: this.minutesCount + n }) }
  minute(n = 1): CarbonInterval { return this.minutes(n) }
  seconds(n: number): CarbonInterval { return this.withPart({ seconds: this.secondsCount + n }) }
  second(n = 1): CarbonInterval { return this.seconds(n) }
  milliseconds(n: number): CarbonInterval { return this.withPart({ milliseconds: this.millisecondsCount + n }) }
  millisecond(n = 1): CarbonInterval { return this.milliseconds(n) }

  // ── Arithmetic & Inversion ───────────────────────────

  invert(): CarbonInterval {
    return this.withPart({ inverted: !this.inverted })
  }

  add(other: CarbonInterval): CarbonInterval {
    const signA = this.inverted ? -1 : 1
    const signB = other.inverted ? -1 : 1
    return new CarbonInterval({
      years: signA * this.yearsCount + signB * other.yearsCount,
      months: signA * this.monthsCount + signB * other.monthsCount,
      weeks: signA * this.weeksCount + signB * other.weeksCount,
      days: signA * this.daysCount + signB * other.daysCount,
      hours: signA * this.hoursCount + signB * other.hoursCount,
      minutes: signA * this.minutesCount + signB * other.minutesCount,
      seconds: signA * this.secondsCount + signB * other.secondsCount,
      milliseconds: signA * this.millisecondsCount + signB * other.millisecondsCount,
      inverted: false,
    })
  }

  sub(other: CarbonInterval): CarbonInterval {
    return this.add(other.invert())
  }

  isEmpty(): boolean {
    return this.yearsCount === 0 && this.monthsCount === 0
      && this.calendarDays() === 0 && this.elapsedMilliseconds() === 0
  }

  /** Whether the interval is made only of years and months (`1 month`, `1 year 6 months`). */
  isWholeMonths(): boolean {
    return (this.yearsCount !== 0 || this.monthsCount !== 0)
      && this.calendarDays() === 0 && this.elapsedMilliseconds() === 0
  }

  isInverted(): boolean {
    return this.totalMilliseconds() < 0
  }

  equals(other: CarbonInterval): boolean {
    const sign = this.inverted === other.inverted ? 1 : -1
    return this.yearsCount === sign * other.yearsCount
      && this.monthsCount === sign * other.monthsCount
      && this.calendarDays() === sign * other.calendarDays()
      && this.elapsedMilliseconds() === sign * other.elapsedMilliseconds()
  }

  // ── Totals ───────────────────────────────────────────

  private clockMilliseconds(): number {
    return this.hoursCount * 3_600_000
      + this.minutesCount * 60_000
      + this.secondsCount * 1000
      + this.millisecondsCount
  }

  private calendarDays(): number {
    return Math.trunc(this.weeksCount * 7 + this.daysCount)
  }

  private elapsedMilliseconds(): number {
    const days = this.weeksCount * 7 + this.daysCount
    return (days * 86_400_000) % 86_400_000 + this.clockMilliseconds()
  }

  /** An estimate using 365-day years, 30-day months and 24-hour days. */
  totalMilliseconds(): number {
    const sign = this.inverted ? -1 : 1
    const total = (
      this.yearsCount * 365 * 86_400_000
      + this.monthsCount * 30 * 86_400_000
      + this.weeksCount * 7 * 86_400_000
      + this.daysCount * 86_400_000
      + this.clockMilliseconds()
    ) * sign
    return total === 0 ? 0 : total
  }

  totalSeconds(): number {
    return this.totalMilliseconds() / 1000
  }

  totalMinutes(): number {
    return this.totalMilliseconds() / 60_000
  }

  totalHours(): number {
    return this.totalMilliseconds() / 3_600_000
  }

  totalDays(): number {
    return this.totalMilliseconds() / 86_400_000
  }

  // ── Application to DateTime ──────────────────────────

  /**
   * Whole days (including those from weeks) follow the local calendar across
   * DST changes. The remaining fraction uses a fixed 24-hour day. Months and
   * years must be integers because their lengths depend on the starting date.
   * `direction` is a multiplier: -1 subtracts, and 3 applies the interval
   * three times in one step (no clamping in between).
   */
  applyTo(date: DateTime, direction: number = 1): DateTime {
    const sign = (this.inverted ? -1 : 1) * direction
    let result = date
    if (this.yearsCount) result = result.addYears(sign * this.yearsCount)
    if (this.monthsCount) result = result.addMonthsNoOverflow(sign * this.monthsCount)
    const wholeDays = this.calendarDays()
    if (wholeDays) result = result.addDays(sign * wholeDays)
    const elapsed = this.elapsedMilliseconds()
    if (elapsed) result = result.addMilliseconds(sign * elapsed)
    return result
  }

  // ── Formatting ───────────────────────────────────────

  forHumans(options: IntervalHumanOptions = {}): string {
    const short = options.short ?? false
    const join = options.join ?? ' '
    const maxParts = options.parts

    // Preserve the chosen units unless opposite signs require borrowing.
    // Calendar fields cannot be converted into elapsed hours without a date.
    let { weeksCount, daysCount, hoursCount, minutesCount, secondsCount, millisecondsCount } = this
    const units = [weeksCount, daysCount, hoursCount, minutesCount, secondsCount, millisecondsCount]

    if (units.some(value => value < 0) && units.some(value => value > 0)) {
      weeksCount = 0
      daysCount = this.calendarDays()
      const ms = this.elapsedMilliseconds()
      hoursCount = Math.trunc(ms / 3_600_000)
      minutesCount = Math.trunc(ms / 60_000) % 60
      secondsCount = Math.trunc(ms / 1000) % 60
      millisecondsCount = ms % 1000
    }

    const entries: Array<[number, string, string, string]> = [
      [this.yearsCount, 'year', 'years', 'y'],
      [this.monthsCount, 'month', 'months', 'mo'],
      [weeksCount, 'week', 'weeks', 'w'],
      [daysCount, 'day', 'days', 'd'],
      [hoursCount, 'hour', 'hours', 'h'],
      [minutesCount, 'minute', 'minutes', 'm'],
      [secondsCount, 'second', 'seconds', 's'],
      [millisecondsCount, 'millisecond', 'milliseconds', 'ms'],
    ]

    const mixed = entries.some(([value]) => value < 0) && entries.some(([value]) => value > 0)
    const formatted: string[] = []

    for (const [rawVal, singular, plural, abbr] of entries) {
      if (rawVal === 0) continue

      const absVal = Math.abs(rawVal)
      const value = mixed ? (this.inverted ? -rawVal : rawVal) : absVal
      formatted.push(short ? `${value}${abbr}` : `${value} ${absVal === 1 ? singular : plural}`)
      if (maxParts !== undefined && formatted.length >= maxParts) break
    }

    if (formatted.length === 0) {
      return short ? '0s' : '0 seconds'
    }

    const joined = formatted.join(join)
    return !mixed && this.isInverted() ? `-${joined}` : joined
  }

  toString(): string {
    return this.forHumans()
  }
}

export { CarbonInterval as DateInterval }
