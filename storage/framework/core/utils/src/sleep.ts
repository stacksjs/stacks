/**
 * Laravel 11/12 `Sleep` utility — fluent, awaitable sleep with full test faking
 * and assertion helpers.
 */

export type SleepFakeCallback = (durationMs: number) => void | Promise<void>
export type SleepAssertionMatcher = Sleep | number | ((durationMs: number) => boolean)

let fakeEnabled = false
let syncWithTimeEnabled = false
let fakeBaseTimeMs: number | null = null
let virtualTimeOffsetMs = 0
let recordedSleeps: number[] = []
let fakeCallbacks: SleepFakeCallback[] = []

const MAX_TIMEOUT_MS = 2_147_483_647

function assertFiniteAmount(amount: number, label = 'Sleep duration'): number {
  if (typeof amount !== 'number' || !Number.isFinite(amount))
    throw new RangeError(`${label} must be a finite number, got ${amount}.`)

  return amount
}

function currentTimestampMs(): number {
  if (fakeEnabled && syncWithTimeEnabled && fakeBaseTimeMs !== null) {
    return fakeBaseTimeMs + virtualTimeOffsetMs
  }

  return Date.now()
}

/**
 * Fluent, lazy, thenable sleep builder.
 *
 * Construction (e.g. `Sleep.for(2).seconds()`) does NOT start sleeping until
 * awaited (`.then()` is called), allowing `Sleep` instances to be passed
 * cleanly to `Sleep.assertSequence([...])`.
 */
export class Sleep implements PromiseLike<void> {
  private pendingAmount: number
  private accumulatedMs = 0
  private unitApplied = false
  private shouldSleep = true
  private whileCondition?: () => boolean | Promise<boolean>

  private constructor(amount: number, alreadyMs = false) {
    assertFiniteAmount(amount)

    if (alreadyMs) {
      this.pendingAmount = 0
      this.accumulatedMs = Math.max(0, amount)
      this.unitApplied = true
    }
    else {
      this.pendingAmount = amount
    }
  }

  /** Start building a sleep duration of `duration` units (chain `.seconds()`, `.milliseconds()`, etc.). */
  static for(duration: number): Sleep {
    assertFiniteAmount(duration)
    return new Sleep(duration)
  }

  /** Sleep until the specified `Date`, epoch timestamp (ms), or ISO date string. */
  static until(timestamp: Date | number | string): Sleep {
    const targetMs = timestamp instanceof Date
      ? timestamp.getTime()
      : typeof timestamp === 'number'
        ? timestamp
        : new Date(timestamp).getTime()

    const diffMs = Number.isFinite(targetMs) ? Math.max(0, targetMs - currentTimestampMs()) : 0
    return new Sleep(diffMs, true)
  }

  /** Sleep for `microseconds` (converted to milliseconds). */
  static usleep(microseconds: number): Sleep {
    assertFiniteAmount(microseconds, 'Sleep microseconds')
    return new Sleep(Math.max(0, microseconds) / 1000, true)
  }

  /** Sleep for `seconds`. */
  static sleep(seconds: number): Sleep {
    return Sleep.for(seconds).seconds()
  }

  /**
   * Enable fake sleep mode for tests. Sleeps resolve immediately without real
   * timers and are recorded for assertion helpers.
   */
  static fake(syncWithTime = false): void {
    fakeEnabled = true
    syncWithTimeEnabled = syncWithTime
    fakeBaseTimeMs = syncWithTime ? Date.now() : null
    virtualTimeOffsetMs = 0
    recordedSleeps = []
  }

  /** Toggle syncing fake sleeps with the virtual clock offset. */
  static syncWithTime(sync = true): void {
    syncWithTimeEnabled = sync

    if (sync && fakeBaseTimeMs === null) {
      fakeBaseTimeMs = Date.now()
    }
  }

  /** Current virtual clock timestamp (Date.now() + faked sleep offset when synced). */
  static now(): number {
    return currentTimestampMs()
  }

  /** Register a callback invoked whenever a sleep executes in fake mode. */
  static whenFakingSleep(callback: SleepFakeCallback): () => void {
    fakeCallbacks.push(callback)
    return () => {
      const idx = fakeCallbacks.indexOf(callback)
      if (idx !== -1)
        fakeCallbacks.splice(idx, 1)
    }
  }

  /** Restore real sleep behavior and clear all recorded fake sleeps & hooks. */
  static restore(): void {
    fakeEnabled = false
    syncWithTimeEnabled = false
    fakeBaseTimeMs = null
    virtualTimeOffsetMs = 0
    recordedSleeps = []
    fakeCallbacks = []
  }

  /** Alias for `Sleep.restore()`. */
  static unfake(): void {
    Sleep.restore()
  }

  /** Return a snapshot of all recorded sleep durations (in milliseconds). */
  static recorded(): number[] {
    return [...recordedSleeps]
  }

  /**
   * Assert that sleep was called.
   *
   * - `Sleep.assertSlept()` -> slept at least once
   * - `Sleep.assertSlept(cb)` -> at least one sleep matched `cb(durationMs)`
   * - `Sleep.assertSlept(cb, times)` -> exactly `times` sleeps matched `cb(durationMs)`
   * - `Sleep.assertSlept(ms, times?)` -> exact duration match
   */
  static assertSlept(
    callback?: ((durationMs: number) => boolean) | number,
    times?: number,
  ): void {
    if (callback === undefined) {
      if (times !== undefined) {
        if (recordedSleeps.length !== times) {
          throw new Error(`Expected to sleep ${times} time(s), but slept ${recordedSleeps.length} time(s).`)
        }

        return
      }

      if (recordedSleeps.length === 0) {
        throw new Error('Expected Sleep to be called at least once, but it was never called.')
      }

      return
    }

    const predicate: (durationMs: number) => boolean = typeof callback === 'number'
      ? ms => ms === callback
      : callback

    const matched = recordedSleeps.filter(ms => predicate(ms))

    if (times !== undefined) {
      if (matched.length !== times) {
        throw new Error(`Expected matching sleep ${times} time(s), but matched ${matched.length} time(s). Recorded: [${recordedSleeps.join(', ')}]`)
      }
    }
    else if (matched.length === 0) {
      throw new Error(`Expected a matching sleep, but none matched. Recorded: [${recordedSleeps.join(', ')}]`)
    }
  }

  /** Assert that sleep occurred exactly `expected` times. */
  static assertSleptTimes(expected: number): void {
    if (recordedSleeps.length !== expected) {
      throw new Error(`Expected to sleep ${expected} time(s), but slept ${recordedSleeps.length} time(s).`)
    }
  }

  /** Assert that no sleep occurred. */
  static assertNeverSlept(): void {
    if (recordedSleeps.length !== 0) {
      throw new Error(`Expected never to sleep, but slept ${recordedSleeps.length} time(s): [${recordedSleeps.join(', ')}]`)
    }
  }

  /**
   * Assert that recorded sleeps match `expected` in exact order and length.
   * Each entry may be a `Sleep` instance (comparing `.durationMs`), a number in
   * milliseconds, or a predicate `(durationMs: number) => boolean`.
   */
  static assertSequence(expected: readonly SleepAssertionMatcher[]): void {
    if (recordedSleeps.length !== expected.length) {
      throw new Error(
        `Expected sleep sequence of length ${expected.length}, but got ${recordedSleeps.length}. Recorded: [${recordedSleeps.join(', ')}]`,
      )
    }

    for (let i = 0; i < expected.length; i++) {
      const actual = recordedSleeps[i]!
      const matcher = expected[i]!
      let ok = false

      if (matcher instanceof Sleep) {
        ok = actual === matcher.durationMs
      }
      else if (typeof matcher === 'number') {
        ok = actual === matcher
      }
      else if (typeof matcher === 'function') {
        ok = Boolean(matcher(actual))
      }

      if (!ok) {
        const desc = matcher instanceof Sleep
          ? `${matcher.durationMs}ms`
          : typeof matcher === 'number'
            ? `${matcher}ms`
            : 'predicate'
        throw new Error(`Sleep sequence mismatch at index ${i}: expected ${desc}, got ${actual}ms.`)
      }
    }
  }

  /** Total configured sleep duration in milliseconds. */
  get durationMs(): number {
    // If no unit method was chained after `Sleep.for(n)`, default to milliseconds.
    return this.unitApplied ? this.accumulatedMs : Math.max(0, this.accumulatedMs + this.pendingAmount)
  }

  private addScaled(multiplier: number): this {
    const added = Math.max(0, this.pendingAmount) * multiplier
    const next = this.accumulatedMs + added
    assertFiniteAmount(next, 'Total sleep duration')
    this.accumulatedMs = next
    this.pendingAmount = 0
    this.unitApplied = true
    return this
  }

  microseconds(): this {
    return this.addScaled(1 / 1000)
  }

  microsecond(): this {
    return this.microseconds()
  }

  milliseconds(): this {
    return this.addScaled(1)
  }

  millisecond(): this {
    return this.milliseconds()
  }

  ms(): this {
    return this.milliseconds()
  }

  seconds(): this {
    return this.addScaled(1000)
  }

  second(): this {
    return this.seconds()
  }

  minutes(): this {
    return this.addScaled(60_000)
  }

  minute(): this {
    return this.minutes()
  }

  hours(): this {
    return this.addScaled(3_600_000)
  }

  hour(): this {
    return this.hours()
  }

  /** Chain an additional duration segment, e.g. `Sleep.for(1).second().and(500).milliseconds()`. */
  and(duration: number): this {
    assertFiniteAmount(duration)
    this.pendingAmount = duration
    this.unitApplied = false
    return this
  }

  /** Only sleep when `condition` evaluates truthy. */
  when(condition: boolean | (() => boolean)): this {
    this.shouldSleep = Boolean(typeof condition === 'function' ? condition() : condition)
    return this
  }

  /** Skip sleeping when `condition` evaluates truthy. */
  unless(condition: boolean | (() => boolean)): this {
    this.shouldSleep = !Boolean(typeof condition === 'function' ? condition() : condition)
    return this
  }

  /** Repeat sleeping while `condition()` returns truthy. */
  while(condition: () => boolean | Promise<boolean>): this {
    this.whileCondition = condition
    return this
  }

  private async sleepOnce(ms: number): Promise<void> {
    if (fakeEnabled) {
      recordedSleeps.push(ms)

      if (syncWithTimeEnabled) {
        virtualTimeOffsetMs += ms
      }

      for (const cb of [...fakeCallbacks]) {
        await cb(ms)
      }

      return
    }

    if (ms <= 0)
      return

    let remaining = ms

    while (remaining > 0) {
      const chunk = Math.min(remaining, MAX_TIMEOUT_MS)
      await new Promise<void>(resolve => setTimeout(resolve, chunk))
      remaining -= chunk
    }
  }

  private async execute(): Promise<void> {
    if (!this.shouldSleep)
      return

    const ms = this.durationMs

    if (this.whileCondition) {
      while (await this.whileCondition()) {
        await this.sleepOnce(ms)
      }

      return
    }

    await this.sleepOnce(ms)
  }

  then<TResult1 = void, TResult2 = never>(
    onfulfilled?: ((value: void) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected)
  }
}
