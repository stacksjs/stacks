import { describe, expect, it } from 'bun:test'
import { parseCron } from '../src/parser'

describe('@stacksjs/cron Round 5 hardening', () => {
  it('resolves SUN as 7 when used as a range end (FRI-SUN, SAT-SUN)', () => {
    // 2026-10-30 is Friday 00:00 UTC
    const fri = new Date('2026-10-30T00:00:00Z')
    expect(parseCron('0 9 * * FRI-SUN', fri)?.toISOString()).toBe('2026-10-30T09:00:00.000Z')
    // From Friday 10:00 -> Saturday 09:00 -> Sunday 09:00
    const sat = parseCron('0 9 * * FRI-SUN', new Date('2026-10-30T10:00:00Z'))
    expect(sat?.toISOString()).toBe('2026-10-31T09:00:00.000Z')
    const sun = parseCron('0 9 * * FRI-SUN', sat!)
    expect(sun?.toISOString()).toBe('2026-11-01T09:00:00.000Z')
    expect(sun?.getUTCDay()).toBe(0)
  })

  it('caps * and start/step expansion at 6 so 1/2 yields Mon/Wed/Fri without Sunday', () => {
    // 2026-11-01 is Sunday 00:00 UTC
    const sun = new Date('2026-11-01T00:00:00Z')
    const first = parseCron('0 9 * * 1/2', sun)!
    expect(first.getUTCDay()).toBe(1) // Monday Nov 2 (NOT Sunday Nov 1!)
    const second = parseCron('0 9 * * 1/2', first)!
    expect(second.getUTCDay()).toBe(3) // Wednesday Nov 4
    const third = parseCron('0 9 * * 1/2', second)!
    expect(third.getUTCDay()).toBe(5) // Friday Nov 6
    const fourth = parseCron('0 9 * * 1/2', third)!
    expect(fourth.getUTCDay()).toBe(1) // Next Monday Nov 9 (skips Sunday!)
  })

  it('still accepts explicit 7 as Sunday', () => {
    const sat = new Date('2026-10-31T00:00:00Z')
    const sun = parseCron('0 9 * * 7', sat)!
    expect(sun.toISOString()).toBe('2026-11-01T09:00:00.000Z')
    expect(sun.getUTCDay()).toBe(0)
  })

  it('returns null immediately for impossible static dates (Feb 30/31, Apr 31)', () => {
    const start = performance.now()
    expect(parseCron('0 0 30 2 *', new Date('2026-01-01T00:00:00Z'))).toBeNull()
    expect(parseCron('0 0 31 2 *', new Date('2026-01-01T00:00:00Z'), { tz: 'America/New_York' })).toBeNull()
    expect(parseCron('0 0 31 4 *', new Date('2026-01-01T00:00:00Z'), { tz: 'Asia/Tokyo' })).toBeNull()
    expect(performance.now() - start).toBeLessThan(50)
  })

  it('rejects explicit empty-string tz option', () => {
    expect(() => parseCron('0 9 * * *', new Date('2026-01-01T00:00:00Z'), { tz: '' })).toThrow(RangeError)
    expect(() => parseCron('0 9 * * *', new Date('2026-01-01T00:00:00Z'), { tz: '   ' })).toThrow(RangeError)
  })

  it('jumps efficiently across months and days in TZ-aware search (including DST)', () => {
    const start = performance.now()
    // Jump from January 2 to December 25 in Los Angeles (almost a full year across both DST transitions)
    const next = parseCron('0 9 25 12 *', new Date('2026-01-02T00:00:00Z'), { tz: 'America/Los_Angeles' })
    const elapsed = performance.now() - start
    // Dec 25 09:00 PST (UTC-8) = 17:00 UTC
    expect(next?.toISOString()).toBe('2026-12-25T17:00:00.000Z')
    expect(elapsed).toBeLessThan(200)
  })
})
