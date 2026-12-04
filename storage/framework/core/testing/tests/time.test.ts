/**
 * Clock control (stacksjs/stacks#2581).
 *
 * `afterEach(useRealTime)` is not decoration: the system time is process-wide
 * and bun does not roll it back between files, so a test that froze the clock
 * and did not restore it would break every later suite in the run - including
 * the ones in this very file.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import {
  autoRestoreTime,
  freezeSecond,
  freezeTime,
  travel,
  travelBack,
  travelTo,
  useRealTime,
} from '../src/time'

afterEach(useRealTime)

describe('freezeTime', () => {
  it('stops the clock at the given moment', () => {
    freezeTime('2024-01-15T10:00:00Z')
    expect(new Date().toISOString()).toBe('2024-01-15T10:00:00.000Z')
  })

  it('holds it there across reads', () => {
    // The point of freezing: two reads either side of some work agree.
    freezeTime('2024-01-15T10:00:00Z')
    const first = Date.now()
    for (let i = 0; i < 1e5; i++) { /* burn a little wall clock */ }
    expect(Date.now()).toBe(first)
  })

  it('accepts a Date, an ISO string and an epoch number', () => {
    for (const at of [new Date('2024-06-01T00:00:00Z'), '2024-06-01T00:00:00Z', Date.parse('2024-06-01T00:00:00Z')]) {
      freezeTime(at)
      expect(new Date().toISOString()).toBe('2024-06-01T00:00:00.000Z')
    }
  })

  it('freezes at now when given nothing', () => {
    const before = Date.now()
    const frozen = freezeTime()
    expect(frozen.getTime()).toBeGreaterThanOrEqual(before)
    expect(Date.now()).toBe(frozen.getTime())
  })

  it('returns the moment it froze at, so a test can assert against it', () => {
    const at = freezeTime('2024-01-15T10:00:00Z')
    expect(at.toISOString()).toBe('2024-01-15T10:00:00.000Z')
  })

  it('rejects a time it cannot parse rather than freezing at Invalid Date', () => {
    // `new Date('nonsense')` is a Date whose getTime() is NaN. Passing that to
    // setSystemTime would leave the clock somewhere unpredictable, which is a
    // far worse failure than an argument error.
    expect(() => freezeTime('nonsense')).toThrow(TypeError)
    expect(() => freezeTime(Number.NaN)).toThrow(TypeError)
  })
})

describe('travelTo', () => {
  it('moves the clock and leaves it frozen', () => {
    travelTo(new Date('2024-06-01T00:00:00Z'))
    expect(new Date().getMonth()).toBe(5) // June
    const first = Date.now()
    expect(Date.now()).toBe(first)
  })

  it('can be called again to move on', () => {
    freezeTime('2024-01-15T10:00:00Z')
    travelTo('2024-06-01T00:00:00Z')
    expect(new Date().toISOString()).toBe('2024-06-01T00:00:00.000Z')
  })
})

describe('useRealTime', () => {
  it('hands the clock back', () => {
    freezeTime('2024-01-15T10:00:00Z')
    expect(new Date().getFullYear()).toBe(2024)

    useRealTime()
    expect(new Date().getFullYear()).toBeGreaterThan(2024)
  })

  it('is safe to call when the clock was never frozen', () => {
    // `afterEach(useRealTime)` runs after every test, including the ones that
    // never touched the clock.
    expect(() => useRealTime()).not.toThrow()
  })
})

describe('fluent time travel & scoped callbacks', () => {
  it('travels forward and backward across every time unit', () => {
    freezeTime('2024-01-31T12:00:00.000Z')

    travel(500).milliseconds()
    expect(new Date().toISOString()).toBe('2024-01-31T12:00:00.500Z')

    travel(30).seconds()
    expect(new Date().toISOString()).toBe('2024-01-31T12:00:30.500Z')

    travel(10).minutes()
    expect(new Date().toISOString()).toBe('2024-01-31T12:10:30.500Z')

    travel(2).hours()
    expect(new Date().toISOString()).toBe('2024-01-31T14:10:30.500Z')

    travel(-2).hours()
    expect(new Date().toISOString()).toBe('2024-01-31T12:10:30.500Z')

    travel(1).week()
    expect(new Date().toISOString()).toBe('2024-02-07T12:10:30.500Z')

    travel(-7).days()
    expect(new Date().toISOString()).toBe('2024-01-31T12:10:30.500Z')

    // Month-end clamping: Jan 31 + 1 month in leap year 2024 -> Feb 29
    travel(1).month()
    expect(new Date().toISOString()).toBe('2024-02-29T12:10:30.500Z')

    // Feb 29 2024 + 1 year -> Feb 28 2025
    travel(1).year()
    expect(new Date().toISOString()).toBe('2025-02-28T12:10:30.500Z')

    travel(-1).years()
    expect(new Date().toISOString()).toBe('2024-02-28T12:10:30.500Z')

    travelBack()
    expect(new Date().getFullYear()).toBeGreaterThan(2024)
  })

  it('rejects non-finite offsets', () => {
    expect(() => travel(Number.NaN)).toThrow(TypeError)
    expect(() => travel(Number.POSITIVE_INFINITY)).toThrow(TypeError)
  })

  it('auto-restores clock after sync and async travel callbacks, including nested freezeTime', async () => {
    freezeTime('2024-03-01T00:00:00.000Z')

    const syncVal = travel(5).days((now) => {
      expect(now.toISOString()).toBe('2024-03-06T00:00:00.000Z')
      expect(new Date().toISOString()).toBe('2024-03-06T00:00:00.000Z')
      return 42
    })
    expect(syncVal).toBe(42)
    // Restored to the outer frozen clock, not real time
    expect(new Date().toISOString()).toBe('2024-03-01T00:00:00.000Z')

    const asyncVal = await travel(2).hours(async () => {
      await Promise.resolve()
      expect(new Date().toISOString()).toBe('2024-03-01T02:00:00.000Z')
      return 'done'
    })
    expect(asyncVal).toBe('done')
    expect(new Date().toISOString()).toBe('2024-03-01T00:00:00.000Z')

    expect(() => travel(1).day(() => {
      throw new Error('inner failure')
    })).toThrow('inner failure')
    expect(new Date().toISOString()).toBe('2024-03-01T00:00:00.000Z')
  })

  it('supports freezeTime and travelTo with sync and async callbacks', async () => {
    const res = freezeTime('2023-05-10T08:00:00.000Z', (now) => {
      expect(now.toISOString()).toBe('2023-05-10T08:00:00.000Z')
      return now.getUTCFullYear()
    })
    expect(res).toBe(2023)
    expect(new Date().getFullYear()).toBeGreaterThan(2024)

    const nowResult = await freezeTime(async (frozen) => {
      await Promise.resolve()
      expect(Date.now()).toBe(frozen.getTime())
      return 'ok'
    })
    expect(nowResult).toBe('ok')

    const toResult = await travelTo('2022-11-11T11:11:11.000Z', async () => {
      await Promise.resolve()
      expect(new Date().getUTCFullYear()).toBe(2022)
      return true
    })
    expect(toResult).toBe(true)
    expect(new Date().getFullYear()).toBeGreaterThan(2024)
  })

  it('freezeSecond truncates milliseconds and supports callbacks', async () => {
    const truncated = freezeSecond()
    expect(truncated.getMilliseconds()).toBe(0)
    expect(new Date().getMilliseconds()).toBe(0)
    travelBack()

    const val = await freezeSecond(async (now) => {
      await Promise.resolve()
      expect(now.getMilliseconds()).toBe(0)
      return 'sec'
    })
    expect(val).toBe('sec')
  })

  describe('autoRestoreTime', () => {
    autoRestoreTime()

    it('freezes time inside one test', () => {
      freezeTime('2020-01-01T00:00:00.000Z')
      expect(new Date().getUTCFullYear()).toBe(2020)
    })

    it('sees real time in the next test automatically', () => {
      expect(new Date().getUTCFullYear()).toBeGreaterThan(2024)
    })
  })
})
