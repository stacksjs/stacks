import { afterEach, beforeEach, setSystemTime } from 'bun:test'

/**
 * Controlling the clock in a test (stacksjs/stacks#2581).
 *
 * Thin on purpose: `bun:test` already has `setSystemTime`, and these helpers
 * give tests expressive time travel (`freezeTime`, `freezeSecond`, `travelTo`,
 * `travel(5).days()`, `travelBack()`, `useRealTime()`) plus safe scoped
 * callbacks and optional `afterEach` auto-restoration.
 */

/** What a caller may name a moment with. */
export type TimeLike = Date | string | number

export type TimeTravelCallback<T> = (now: Date) => T

const TIME_STATE_KEY = Symbol.for('stacks.testing.timeState')
interface TestingTimeState {
  clockFrozen: boolean
  frozenAt: Date | null
  inTestExecution: boolean
  modifiedDuringTest: boolean
}
const timeState: TestingTimeState = ((globalThis as Record<symbol, unknown>)[TIME_STATE_KEY] as TestingTimeState | undefined) ?? (() => {
  const state: TestingTimeState = {
    clockFrozen: false,
    frozenAt: null,
    inTestExecution: false,
    modifiedDuringTest: false,
  }
  ;(globalThis as Record<symbol, unknown>)[TIME_STATE_KEY] = state
  return state
})()

function toDate(at: TimeLike): Date {
  const date = at instanceof Date ? new Date(at.getTime()) : new Date(at)
  if (Number.isNaN(date.getTime()))
    throw new TypeError(`Not a valid time: ${JSON.stringify(at)}`)

  return date
}

function applyClock(target: Date): Date {
  setSystemTime(target)
  timeState.clockFrozen = true
  timeState.frozenAt = new Date(target.getTime())
  if (timeState.inTestExecution)
    timeState.modifiedDuringTest = true
  return new Date(target.getTime())
}

function runWithClock<T>(target: Date, callback: TimeTravelCallback<T>): T {
  const wasFrozen = timeState.clockFrozen
  const previousFrozenAt = timeState.frozenAt ? new Date(timeState.frozenAt.getTime()) : null
  const wasModifiedDuringTest = timeState.modifiedDuringTest

  const applied = applyClock(target)

  const restore = (): void => {
    if (wasFrozen && previousFrozenAt) {
      setSystemTime(previousFrozenAt)
      timeState.clockFrozen = true
      timeState.frozenAt = previousFrozenAt
    }
    else {
      setSystemTime()
      timeState.clockFrozen = false
      timeState.frozenAt = null
    }

    timeState.modifiedDuringTest = wasModifiedDuringTest
  }

  try {
    const result = callback(applied)
    if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function') {
      return Promise.resolve(result).finally(restore) as unknown as T
    }

    restore()
    return result
  }
  catch (error) {
    restore()
    throw error
  }
}

function addMonths(base: Date, months: number): Date {
  const whole = Math.trunc(months)
  const result = new Date(base.getTime())
  const day = result.getUTCDate()
  result.setUTCDate(1)
  result.setUTCMonth(result.getUTCMonth() + whole)
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate()
  result.setUTCDate(Math.min(day, lastDay))
  const fraction = months - whole

  if (fraction !== 0) {
    result.setTime(result.getTime() + Math.round(fraction * 30 * 24 * 60 * 60 * 1000))
  }

  return result
}

function addYears(base: Date, years: number): Date {
  return addMonths(base, years * 12)
}

/**
 * Stop the clock at `at` (or now), or freeze it for the duration of a
 * synchronous or asynchronous `callback` and automatically restore afterwards.
 */
export function freezeTime(at?: TimeLike): Date
export function freezeTime<T>(callback: TimeTravelCallback<T>): T
export function freezeTime<T>(at: TimeLike, callback: TimeTravelCallback<T>): T
export function freezeTime<T>(
  atOrCallback?: TimeLike | TimeTravelCallback<T>,
  callback?: TimeTravelCallback<T>,
): Date | T {
  if (typeof atOrCallback === 'function') {
    return runWithClock(new Date(), atOrCallback)
  }

  const target = atOrCallback === undefined ? new Date() : toDate(atOrCallback)

  if (typeof callback === 'function') {
    return runWithClock(target, callback)
  }

  return applyClock(target)
}

/**
 * Freeze the clock at the start of the current second (milliseconds set to `0`).
 * If a callback is passed, restores the clock automatically once it completes.
 */
export function freezeSecond(): Date
export function freezeSecond<T>(callback: TimeTravelCallback<T>): T

export function freezeSecond<T>(callback?: TimeTravelCallback<T>): Date | T {
  const now = new Date()
  now.setMilliseconds(0)

  if (typeof callback === 'function') {
    return runWithClock(now, callback)
  }

  return applyClock(now)
}

/**
 * Move the clock to `at`, leaving it frozen there — or, when `callback` is
 * provided, restore the previous clock automatically once `callback` finishes.
 */
export function travelTo(at: TimeLike): Date
export function travelTo<T>(at: TimeLike, callback: TimeTravelCallback<T>): T

export function travelTo<T>(at: TimeLike, callback?: TimeTravelCallback<T>): Date | T {
  const target = toDate(at)

  if (typeof callback === 'function') {
    return runWithClock(target, callback)
  }

  return applyClock(target)
}

/**
 * Fluent builder returned by {@link travel}. Supports both positive (forward)
 * and negative (backward) offsets, as well as optional scoped callbacks that
 * restore the clock automatically in `finally`.
 */
export class TimeTravelBuilder {
  private readonly amount: number

  constructor(amount: number) {
    if (!Number.isFinite(amount))
      throw new TypeError(`travel() expects a finite number, got ${amount}`)

    this.amount = amount
  }

  private shiftMs(ms: number): Date
  private shiftMs<T>(ms: number, callback: TimeTravelCallback<T>): T
  private shiftMs<T>(ms: number, callback?: TimeTravelCallback<T>): Date | T {
    const target = new Date(Date.now() + Math.round(ms))
    if (typeof callback === 'function')
      return runWithClock(target, callback)

    return applyClock(target)
  }

  milliseconds(): Date
  milliseconds<T>(callback: TimeTravelCallback<T>): T
  milliseconds<T>(callback?: TimeTravelCallback<T>): Date | T {
    return callback ? this.shiftMs(this.amount, callback) : this.shiftMs(this.amount)
  }

  millisecond(): Date
  millisecond<T>(callback: TimeTravelCallback<T>): T
  millisecond<T>(callback?: TimeTravelCallback<T>): Date | T {
    return callback ? this.milliseconds(callback) : this.milliseconds()
  }

  seconds(): Date
  seconds<T>(callback: TimeTravelCallback<T>): T
  seconds<T>(callback?: TimeTravelCallback<T>): Date | T {
    return callback ? this.shiftMs(this.amount * 1000, callback) : this.shiftMs(this.amount * 1000)
  }

  second(): Date
  second<T>(callback: TimeTravelCallback<T>): T
  second<T>(callback?: TimeTravelCallback<T>): Date | T {
    return callback ? this.seconds(callback) : this.seconds()
  }

  minutes(): Date
  minutes<T>(callback: TimeTravelCallback<T>): T
  minutes<T>(callback?: TimeTravelCallback<T>): Date | T {
    return callback ? this.shiftMs(this.amount * 60_000, callback) : this.shiftMs(this.amount * 60_000)
  }

  minute(): Date
  minute<T>(callback: TimeTravelCallback<T>): T
  minute<T>(callback?: TimeTravelCallback<T>): Date | T {
    return callback ? this.minutes(callback) : this.minutes()
  }

  hours(): Date
  hours<T>(callback: TimeTravelCallback<T>): T
  hours<T>(callback?: TimeTravelCallback<T>): Date | T {
    return callback ? this.shiftMs(this.amount * 3_600_000, callback) : this.shiftMs(this.amount * 3_600_000)
  }

  hour(): Date
  hour<T>(callback: TimeTravelCallback<T>): T
  hour<T>(callback?: TimeTravelCallback<T>): Date | T {
    return callback ? this.hours(callback) : this.hours()
  }

  days(): Date
  days<T>(callback: TimeTravelCallback<T>): T
  days<T>(callback?: TimeTravelCallback<T>): Date | T {
    return callback ? this.shiftMs(this.amount * 86_400_000, callback) : this.shiftMs(this.amount * 86_400_000)
  }

  day(): Date
  day<T>(callback: TimeTravelCallback<T>): T
  day<T>(callback?: TimeTravelCallback<T>): Date | T {
    return callback ? this.days(callback) : this.days()
  }

  weeks(): Date
  weeks<T>(callback: TimeTravelCallback<T>): T
  weeks<T>(callback?: TimeTravelCallback<T>): Date | T {
    return callback ? this.shiftMs(this.amount * 7 * 86_400_000, callback) : this.shiftMs(this.amount * 7 * 86_400_000)
  }

  week(): Date
  week<T>(callback: TimeTravelCallback<T>): T
  week<T>(callback?: TimeTravelCallback<T>): Date | T {
    return callback ? this.weeks(callback) : this.weeks()
  }

  months(): Date
  months<T>(callback: TimeTravelCallback<T>): T
  months<T>(callback?: TimeTravelCallback<T>): Date | T {
    const target = addMonths(new Date(), this.amount)
    if (typeof callback === 'function')
      return runWithClock(target, callback)

    return applyClock(target)
  }

  month(): Date
  month<T>(callback: TimeTravelCallback<T>): T
  month<T>(callback?: TimeTravelCallback<T>): Date | T {
    return callback ? this.months(callback) : this.months()
  }

  years(): Date
  years<T>(callback: TimeTravelCallback<T>): T
  years<T>(callback?: TimeTravelCallback<T>): Date | T {
    const target = addYears(new Date(), this.amount)
    if (typeof callback === 'function')
      return runWithClock(target, callback)

    return applyClock(target)
  }

  year(): Date
  year<T>(callback: TimeTravelCallback<T>): T
  year<T>(callback?: TimeTravelCallback<T>): Date | T {
    return callback ? this.years(callback) : this.years()
  }
}

/**
 * Fluent relative time travel, e.g. `travel(5).days()`, `travel(-2).hours()`,
 * or `await travel(1).week(async () => { ... })`.
 */
export function travel(amount: number): TimeTravelBuilder {
  return new TimeTravelBuilder(amount)
}

/**
 * Hand the clock back to the operating system.
 */
export function useRealTime(): void {
  setSystemTime()
  timeState.clockFrozen = false
  timeState.frozenAt = null
  timeState.modifiedDuringTest = false
}

/**
 * Alias for {@link useRealTime}, matching Laravel's `travelBack()`.
 */
export function travelBack(): void {
  useRealTime()
}

/**
 * Register an `afterEach` hook in the current test scope that restores real
 * system time whenever the clock was frozen or travelled.
 */
export function autoRestoreTime(): void {
  afterEach(() => {
    if (timeState.clockFrozen)
      useRealTime()
  })
}

// Safely track time mutations made inside individual tests (`beforeEach` ->
// `afterEach`) so a test that calls `travel()` or `freezeTime()` does not leak
// into subsequent tests, while preserving clocks intentionally frozen outside
// a test (e.g. in `beforeAll` or standalone scripts).
try {
  beforeEach(() => {
    timeState.inTestExecution = true
    timeState.modifiedDuringTest = false
  })
  afterEach(() => {
    const shouldRestore = timeState.modifiedDuringTest
    timeState.inTestExecution = false
    timeState.modifiedDuringTest = false
    if (shouldRestore)
      useRealTime()
  })
}
catch {
  // Imported outside of `bun test`.
}
