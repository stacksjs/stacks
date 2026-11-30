import { describe, expect, test } from 'bun:test'
import { parse, parseCron } from '../src'

describe('@stacksjs/cron adversarial edge cases', () => {
  test('computes leap day (Feb 29) accurately across non-leap years', () => {
    const from = new Date('2025-03-01T00:00:00Z')
    const next = parse('0 0 29 2 *', from)
    expect(next).toBeInstanceOf(Date)
    expect(next!.toISOString()).toBe('2028-02-29T00:00:00.000Z')
  })

  test('impossible calendar date (Feb 31) terminates quickly without hanging', () => {
    const start = performance.now()
    let threw = false
    let result: Date | null | undefined
    try {
      result = parse('0 0 31 2 *', new Date('2026-01-01T00:00:00Z'))
    }
    catch {
      threw = true
    }
    expect(performance.now() - start).toBeLessThan(500)
    expect(threw || result === null || result === undefined).toBe(true)
  })

  test('rejects invalid expressions: step 0, out-of-range fields, inverted ranges, and garbage', () => {
    const invalid = [
      '',
      '   ',
      '* * * *',
      '* * * * * * *',
      '60 * * * *',
      '* 24 * * *',
      '* * 0 * *',
      '* * 32 * *',
      '* * * 0 *',
      '* * * 13 *',
      '*/0 * * * *',
      '*/-1 * * * *',
      '5-2 * * * *',
      '@notanickname',
      'abc * * * *',
    ]

    for (const expr of invalid) {
      let rejected = false
      try {
        const res = parseCron(expr, new Date('2026-01-01T00:00:00Z'))
        if (res === null || res === undefined)
          rejected = true
      }
      catch {
        rejected = true
      }
      expect(rejected).toBe(true)
    }
  })

  test('handles all standard cron nicknames and Sunday as both 0 and 7', () => {
    const ref = new Date('2026-01-01T12:30:00Z')
    expect(parse('@hourly', ref)?.toISOString()).toBe('2026-01-01T13:00:00.000Z')
    expect(parse('@daily', ref)?.toISOString()).toBe('2026-01-02T00:00:00.000Z')
    expect(parse('@monthly', ref)?.toISOString()).toBe('2026-02-01T00:00:00.000Z')
    expect(parse('@yearly', ref)?.toISOString()).toBe('2027-01-01T00:00:00.000Z')

    const sun0 = parse('0 9 * * 0', ref)
    const sun7 = parse('0 9 * * 7', ref)
    expect(sun0?.toISOString()).toBe(sun7?.toISOString())
  })
})
