import type { IntervalSpec } from './interval'
import { CarbonInterval } from './interval'
import { DateTime } from './now'

export type PeriodDateInput = DateTime | Date | string
export type PeriodIntervalInput = CarbonInterval | IntervalSpec
/** The zero-based step from the start date, including excluded and rejected dates. */
export type PeriodFilter = (date: DateTime, index: number) => boolean

function toDateTime(input: PeriodDateInput): DateTime {
  if (input instanceof DateTime) return input

  return new DateTime(input)
}

function toInterval(input: PeriodIntervalInput): CarbonInterval {
  if (input instanceof CarbonInterval) return input

  return CarbonInterval.fromString(input)
}

function isLikelyIntervalString(value: string): boolean {
  const trimmed = value.trim()
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return false

  try {
    CarbonInterval.fromString(trimmed)
    return true
  }
  catch {
    return false
  }
}

interface PeriodConfig {
  startDate: DateTime
  interval: CarbonInterval
  endDate: DateTime | null
  excludeStart: boolean
  excludeEnd: boolean
  maxRecurrences: number | null
  filters: readonly PeriodFilter[]
}

/**
 * Immutable iterable date range inspired by Carbon's `CarbonPeriod`.
 *
 * @example
 * ```ts
 * const period = CarbonPeriod.create('2026-01-01', '1 day', '2026-01-05')
 * for (const day of period) {
 *   console.log(day.toDateString())
 * }
 * ```
 */
export class CarbonPeriod implements Iterable<DateTime> {
  private readonly config: PeriodConfig

  constructor(
    start: PeriodDateInput,
    intervalOrEnd?: PeriodIntervalInput | PeriodDateInput,
    end?: PeriodDateInput,
  ) {
    const startDate = toDateTime(start)
    let interval = CarbonInterval.days(1)
    let endDate: DateTime | null = null

    if (end !== undefined) {
      interval = intervalOrEnd !== undefined
        ? toInterval(intervalOrEnd as PeriodIntervalInput)
        : CarbonInterval.days(1)
      endDate = toDateTime(end)
    }
    else if (intervalOrEnd !== undefined) {
      if (intervalOrEnd instanceof CarbonInterval) {
        interval = intervalOrEnd
      }
      else if (typeof intervalOrEnd === 'string' && isLikelyIntervalString(intervalOrEnd)) {
        interval = CarbonInterval.fromString(intervalOrEnd)
      }
      else {
        endDate = toDateTime(intervalOrEnd as PeriodDateInput)
      }
    }

    if (interval.isEmpty()) {
      throw new RangeError('CarbonPeriod interval must be non-zero')
    }

    this.config = {
      startDate,
      interval,
      endDate,
      excludeStart: false,
      excludeEnd: false,
      maxRecurrences: null,
      filters: [],
    }
  }

  private static fromConfig(config: PeriodConfig): CarbonPeriod {
    const instance = Object.create(CarbonPeriod.prototype) as CarbonPeriod
    Object.defineProperty(instance, 'config', {
      value: config,
      writable: false,
      enumerable: false,
    })
    return instance
  }

  static create(
    start: PeriodDateInput,
    intervalOrEnd?: PeriodIntervalInput | PeriodDateInput,
    end?: PeriodDateInput,
  ): CarbonPeriod {
    return new CarbonPeriod(start, intervalOrEnd, end)
  }

  // ── Immutable fluent configuration ───────────────────

  step(interval: PeriodIntervalInput): CarbonPeriod {
    const resolved = toInterval(interval)
    if (resolved.isEmpty()) {
      throw new RangeError('CarbonPeriod step interval must be non-zero')
    }

    return CarbonPeriod.fromConfig({ ...this.config, interval: resolved })
  }

  since(start: PeriodDateInput): CarbonPeriod {
    return CarbonPeriod.fromConfig({ ...this.config, startDate: toDateTime(start) })
  }

  until(end: PeriodDateInput): CarbonPeriod {
    return CarbonPeriod.fromConfig({ ...this.config, endDate: toDateTime(end) })
  }

  filter(predicate: PeriodFilter): CarbonPeriod {
    return CarbonPeriod.fromConfig({
      ...this.config,
      filters: [...this.config.filters, predicate],
    })
  }

  excludeStartDate(exclude = true): CarbonPeriod {
    return CarbonPeriod.fromConfig({ ...this.config, excludeStart: exclude })
  }

  excludeEndDate(exclude = true): CarbonPeriod {
    return CarbonPeriod.fromConfig({ ...this.config, excludeEnd: exclude })
  }

  recurrences(count: number): CarbonPeriod {
    if (!Number.isFinite(count) || count < 0) {
      throw new RangeError('CarbonPeriod recurrences must be a non-negative number')
    }

    return CarbonPeriod.fromConfig({ ...this.config, maxRecurrences: Math.floor(count) })
  }

  get startDate(): DateTime { return this.config.startDate }
  get endDate(): DateTime | null { return this.config.endDate }
  get interval(): CarbonInterval { return this.config.interval }

  // ── Iteration ────────────────────────────────────────

  *[Symbol.iterator](): Generator<DateTime, void, undefined> {
    const {
      startDate,
      interval,
      endDate,
      excludeStart,
      excludeEnd,
      maxRecurrences,
      filters,
    } = this.config

    if (maxRecurrences !== null && maxRecurrences <= 0) {
      return
    }

    // The same calendar step can advance, stall or reverse in different months.
    // A whole-month step is measured from the start, not from the previous
    // date: Jan 31 + 1 month clamps to Feb 29, and stepping from there gave
    // Mar 29, Apr 29... for good. From the start it is Mar 31, Apr 30.
    const monthly = interval.isWholeMonths()
    let current = startDate
    let next = interval.applyTo(current)
    const forward = next.timestamp >= current.timestamp
    let stepIndex = 0
    let yielded = 0

    while (true) {
      if (endDate !== null) {
        if (forward) {
          if (excludeEnd ? current.timestamp >= endDate.timestamp : current.timestamp > endDate.timestamp) {
            return
          }
        }
        else {
          if (excludeEnd ? current.timestamp <= endDate.timestamp : current.timestamp < endDate.timestamp) {
            return
          }
        }
      }

      const skipStart = stepIndex === 0 && excludeStart

      if (!skipStart) {
        const passesFilters = filters.every(fn => fn(current, stepIndex))

        if (passesFilters) {
          yield current
          yielded++

          if (maxRecurrences !== null && yielded >= maxRecurrences) {
            return
          }
        }
      }

      const progress = forward ? next.timestamp > current.timestamp : next.timestamp < current.timestamp
      if (!progress || current.timestamp === endDate?.timestamp) return

      current = next
      next = monthly ? interval.applyTo(startDate, stepIndex + 2) : interval.applyTo(current)
      stepIndex++
    }
  }

  private assertBounded(methodName: string): void {
    if (this.config.endDate === null && this.config.maxRecurrences === null) {
      throw new RangeError(`Cannot call ${methodName}() on an unbounded CarbonPeriod; set an end date or recurrences().`)
    }
  }

  toArray(): DateTime[] {
    this.assertBounded('toArray')
    return Array.from(this)
  }

  count(): number {
    this.assertBounded('count')
    let n = 0
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    for (const date of this) {
      n++
    }

    return n
  }

  first(): DateTime | undefined {
    for (const date of this) {
      return date
    }

    return undefined
  }

  last(): DateTime | undefined {
    this.assertBounded('last')
    let lastDate: DateTime | undefined

    for (const date of this) {
      lastDate = date
    }

    return lastDate
  }

  contains(target: PeriodDateInput): boolean {
    this.assertBounded('contains')
    const dt = toDateTime(target)

    for (const date of this) {
      if (date.isSame(dt)) return true
    }

    return false
  }

  forEach(callback: (date: DateTime, index: number) => void): void {
    this.assertBounded('forEach')
    let idx = 0
    for (const date of this) {
      callback(date, idx++)
    }
  }

  map<R>(callback: (date: DateTime, index: number) => R): R[] {
    this.assertBounded('map')
    const out: R[] = []
    let idx = 0
    for (const date of this) {
      out.push(callback(date, idx++))
    }
    return out
  }
}

export { CarbonPeriod as DatePeriod }
