import { describe, expect, test } from 'bun:test'
import { parse, parseCron } from '../src'

describe('@stacksjs/cron hardening edge cases', () => {
  test('impossible month/day combos return null in both UTC and timezone mode', () => {
    const ref = new Date('2026-01-01T00:00:00.000Z')
    const impossible = [
      '0 0 30 2 *',
      '0 0 31 2 *',
      '0 0 31 4 *',
      '0 0 31 6 *',
      '0 0 31 9 *',
      '0 0 31 11 *',
    ]
    for (const expr of impossible) {
      expect(parseCron(expr, ref)).toBeNull()
    }
    // Also returns null when tz is explicitly set
    expect(parseCron('0 0 31 4 *', ref, { tz: 'America/New_York' })).toBeNull()
  })

  test('POSIX OR: impossible DOM paired with valid DOW still matches on DOW', () => {
    // April 31 never exists, but Monday (1) in April does -> April 6, 2026 is Monday
    const ref = new Date('2026-04-01T00:00:00.000Z')
    expect(parseCron('0 12 31 4 1', ref)?.toISOString()).toBe('2026-04-06T12:00:00.000Z')
    // Same in timezone mode
    expect(parseCron('0 12 31 4 1', ref, { tz: 'America/New_York' })?.toISOString()).toBe('2026-04-06T16:00:00.000Z')
  })

  test('sub-minute relativeDate always advances strictly to next whole minute without skipping', () => {
    // Even at :59.999, next minute is :01:00.000
    expect(parseCron('* * * * *', new Date('2026-05-01T12:00:59.999Z'))?.toISOString()).toBe('2026-05-01T12:01:00.000Z')
    // At :00.001, next minute is :01:00.000 (does not re-match :00)
    expect(parseCron('* * * * *', new Date('2026-05-01T12:00:00.001Z'))?.toISOString()).toBe('2026-05-01T12:01:00.000Z')
    // Pre-epoch negative timestamp works cleanly
    expect(parseCron('0 0 1 1 *', -1)?.toISOString()).toBe('1970-01-01T00:00:00.000Z')
  })

  test('Australia/Lord_Howe 30-minute DST spring-forward and fall-back transitions', () => {
    // Spring-forward: 2026-10-04 02:00 (+10:30) jumps to 02:30 (+11:00) at 2026-10-03T15:30:00Z
    // 02:15 local does not exist on Oct 4 -> fires on Oct 5 02:15 (+11:00) = 2026-10-04T15:15:00Z
    const beforeSpring = new Date('2026-10-03T14:00:00.000Z') // 00:30 local Oct 4
    expect(parseCron('15 2 * * *', beforeSpring, { tz: 'Australia/Lord_Howe' })?.toISOString())
      .toBe('2026-10-04T15:15:00.000Z')

    // 02:30 local DOES exist right at the jump: 2026-10-03T15:30:00Z
    expect(parseCron('30 2 * * *', beforeSpring, { tz: 'Australia/Lord_Howe' })?.toISOString())
      .toBe('2026-10-03T15:30:00.000Z')

    // Fall-back: 2026-04-05 02:00 (+11:00) falls back to 01:30 (+10:30) at 2026-04-04T15:00:00Z
    // 01:45 occurs twice: 14:45Z (+11:00) and 15:15Z (+10:30)
    const beforeFall = new Date('2026-04-04T14:00:00.000Z') // 01:00 +11:00
    const first = parseCron('45 1 * * *', beforeFall, { tz: 'Australia/Lord_Howe' })
    expect(first?.toISOString()).toBe('2026-04-04T14:45:00.000Z')
    const second = parseCron('45 1 * * *', first!, { tz: 'Australia/Lord_Howe' })
    expect(second?.toISOString()).toBe('2026-04-04T15:15:00.000Z')
  })

  test('timezone leap year Feb 29 boundary crosses UTC date cleanly', () => {
    // At 2024-02-29T00:00:00Z it is still 2024-02-28 19:00 EST in America/New_York
    const utcLeapMidnight = new Date('2024-02-29T00:00:00.000Z')
    expect(parseCron('0 0 29 2 *', utcLeapMidnight, { tz: 'America/New_York' })?.toISOString())
      .toBe('2024-02-29T05:00:00.000Z')

    // At 2024-02-29T05:00:00Z (exact NY leap midnight), next is 2028-02-29 00:00 EST
    const nyLeapMidnight = new Date('2024-02-29T05:00:00.000Z')
    expect(parseCron('0 0 29 2 *', nyLeapMidnight, { tz: 'America/New_York' })?.toISOString())
      .toBe('2028-02-29T05:00:00.000Z')
  })

  test('whitespace, case-insensitive nicknames, named ranges, and numeric bounds', () => {
    const ref = new Date('2026-01-15T10:30:00.000Z')
    // Tabs, leading/trailing spaces, mixed-case nicknames
    expect(parse('  @DAILY\t', ref)?.toISOString()).toBe('2026-01-16T00:00:00.000Z')
    expect(parse('\t0\t\t0   1   JAN-MAR  * ', ref)?.toISOString()).toBe('2026-02-01T00:00:00.000Z')
    // Both DOM=1 and DOW=MON-FRI -> POSIX OR matches Friday Jan 16
    expect(parse('\t0\t\t0   1   JAN-MAR  MON-FRI ', ref)?.toISOString()).toBe('2026-01-16T00:00:00.000Z')

    // Huge step (exceeding field max) still yields the start value without hanging
    expect(parseCron('*/999999 * * * *', new Date('2026-05-01T10:05:00.000Z'))?.toISOString())
      .toBe('2026-05-01T11:00:00.000Z')
    expect(parseCron('5/999999 * * * *', new Date('2026-05-01T10:00:00.000Z'))?.toISOString())
      .toBe('2026-05-01T10:05:00.000Z')

    // Leading zeros in numeric fields
    expect(parseCron('05 09 01 06 *', ref)?.toISOString()).toBe('2026-06-01T09:05:00.000Z')
  })

  test('rejects invalid expressions, negative steps, empty input, and invalid timezone', () => {
    const ref = new Date('2026-01-01T00:00:00.000Z')
    const invalid = [
      '',
      '   ',
      '* * * *',
      '* * * * * * *',
      '*/-1 * * * *',
      '*/0 * * * *',
      '-1 * * * *',
      '0 24 * * *',
      '0 0 0 * *',
      '0 0 32 * *',
      '0 0 * 0 *',
      '0 0 * 13 *',
      '0 0 * * 7-0',
      '0 0 * * -1',
      '@bogus',
    ]
    for (const expr of invalid) {
      expect(() => parseCron(expr, ref)).toThrow()
    }

    expect(() => parseCron('0 0 * * *', ref, { tz: 'Not/A_Real_Timezone' })).toThrow()
    expect(() => parseCron('* * * * *', Number.NEGATIVE_INFINITY)).toThrow(/Invalid date/)
  })
})
