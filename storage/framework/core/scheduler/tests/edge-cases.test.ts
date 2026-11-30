import { describe, expect, test } from 'bun:test'
import { Schedule, sendAt, timeout } from '../src'

describe('@stacksjs/scheduler cron expression & time-window edge cases', () => {
  test('between() rejects invalid start/end dates loudly instead of silently never running', () => {
    const task = new Schedule(() => {}).everyMinute()
    expect(() => task.between('not-a-date', '2026-12-31')).toThrow(/not a valid date/)
    expect(() => task.between('2026-01-01', 'not-a-date')).toThrow(/not a valid date/)
  })

  test('fluent cadence builders produce valid 5-field cron patterns and support timezone + overlap guards', () => {
    const hourly = new Schedule(() => {}).hourly()
    expect(hourly.pattern).toBe('0 * * * *')

    const daily = new Schedule(() => {}).daily().setTimeZone('UTC')
    expect(daily.withoutOverlapping()).toBe(daily)
    expect(daily.pattern).toBe('0 0 * * *')
    expect(daily.timezone).toBe('UTC')

    const weekly = new Schedule(() => {}).weekly()
    expect(weekly.pattern).toBe('0 0 * * 0')

    // Past Date returns null from sendAt and -1 from timeout
    const past = new Date(Date.now() - 60_000)
    expect(sendAt(past)).toBeNull()
    expect(timeout(past)).toBe(-1)
    expect(sendAt('*/5 * * * *')).toBeInstanceOf(Date)
  })
})
