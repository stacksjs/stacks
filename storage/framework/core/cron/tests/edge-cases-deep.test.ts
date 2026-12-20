import { describe, expect, test } from 'bun:test'
import { parse, parseCron } from '../src'

describe('@stacksjs/cron deep edge cases', () => {
  test('leap year Feb 29 exact midnight advances 4 years, and century non-leap 2100 returns null', () => {
    // At exact midnight on leap day 2024-02-29T00:00:00Z, search begins at 00:01 -> next match is 2028-02-29
    const atMidnight = new Date('2024-02-29T00:00:00.000Z')
    expect(parseCron('0 0 29 2 *', atMidnight)?.toISOString()).toBe('2028-02-29T00:00:00.000Z')

    // One minute before midnight on leap day matches that same night
    const beforeMidnight = new Date('2024-02-28T23:59:00.000Z')
    expect(parseCron('0 0 29 2 *', beforeMidnight)?.toISOString()).toBe('2024-02-29T00:00:00.000Z')

    // 2100 is NOT a leap year (divisible by 100, not 400); next Feb 29 is 2104 (> 4 years away) -> null
    const after2096 = new Date('2096-02-29T00:01:00.000Z')
    expect(parseCron('0 0 29 2 *', after2096)).toBeNull()
  })

  test('31st of month skips every 28/29/30-day month across a full calendar year', () => {
    const hits: string[] = []
    let cursor = new Date('2026-01-01T00:00:00.000Z')
    for (let i = 0; i < 7; i++) {
      const next = parseCron('0 0 31 * *', cursor)!
      expect(next).not.toBeNull()
      hits.push(next.toISOString().slice(0, 10))
      cursor = next
    }
    expect(hits).toEqual([
      '2026-01-31',
      '2026-03-31',
      '2026-05-31',
      '2026-07-31',
      '2026-08-31',
      '2026-10-31',
      '2026-12-31',
    ])
  })

  test('steps (*/15, offset 5/15, range-step 10-40/10), lists, and combined expressions match exact sequences', () => {
    const collect = (expr: string, fromIso: string, count: number): string[] => {
      const out: string[] = []
      let cur = new Date(fromIso)
      for (let i = 0; i < count; i++) {
        const next = parse(expr, cur)!
        out.push(next.toISOString().slice(11, 16))
        cur = next
      }
      return out
    }

    expect(collect('*/15 * * * *', '2026-05-01T00:00:00Z', 4)).toEqual(['00:15', '00:30', '00:45', '01:00'])
    expect(collect('5/15 * * * *', '2026-05-01T00:00:00Z', 5)).toEqual(['00:05', '00:20', '00:35', '00:50', '01:05'])
    expect(collect('10-40/10 * * * *', '2026-05-01T00:00:00Z', 5)).toEqual(['00:10', '00:20', '00:30', '00:40', '01:10'])
    expect(collect('0,5-7,59 * * * *', '2026-05-01T00:00:00Z', 5)).toEqual(['00:05', '00:06', '00:07', '00:59', '01:00'])
  })

  test('Sunday as 0, 7, SUN, SUNDAY, and range 5-7 (Fri-Sat-Sun) behave identically', () => {
    // 2026-05-01 is Friday
    const fri = new Date('2026-05-01T00:00:00Z')
    const expectedSun = '2026-05-03T09:00:00.000Z'

    expect(parseCron('0 9 * * 0', fri)?.toISOString()).toBe(expectedSun)
    expect(parseCron('0 9 * * 7', fri)?.toISOString()).toBe(expectedSun)
    expect(parseCron('0 9 * * SUN', fri)?.toISOString()).toBe(expectedSun)
    expect(parseCron('0 9 * * sunday', fri)?.toISOString()).toBe(expectedSun)

    // Range 5-7 covers Fri (5), Sat (6), Sun (7 -> 0)
    const d1 = parseCron('0 9 * * 5-7', fri)!
    const d2 = parseCron('0 9 * * 5-7', d1)!
    const d3 = parseCron('0 9 * * 5-7', d2)!
    const d4 = parseCron('0 9 * * 5-7', d3)!
    expect([d1, d2, d3, d4].map(d => d.toISOString().slice(0, 10))).toEqual([
      '2026-05-01', // Fri
      '2026-05-02', // Sat
      '2026-05-03', // Sun
      '2026-05-08', // Next Fri
    ])
  })

  test('POSIX OR semantics when both dayOfMonth and dayOfWeek are specified', () => {
    // 2026-06-01 is Monday. "15th of month OR Monday" matches June 1 (Mon), June 8 (Mon), June 15 (both), June 22 (Mon)
    // Test June 2026 where 10th is Wednesday: "10th OR Monday" -> June 1 (Mon), June 8 (Mon), June 10 (Wed), June 15 (Mon)
    const start = new Date('2026-05-31T23:59:00Z')
    const dates: string[] = []
    let cur = start
    for (let i = 0; i < 4; i++) {
      const next = parseCron('0 12 10 * 1', cur)!
      dates.push(next.toISOString().slice(0, 10))
      cur = next
    }
    expect(dates).toEqual(['2026-06-01', '2026-06-08', '2026-06-10', '2026-06-15'])
  })

  test('a stepped wildcard day field ANDs with a weekday, as Vixie cron does', () => {
    // 2026-12-20 is a Sunday. Odd days that are Tuesdays: Dec 22 is even, Dec 29 is odd.
    expect(parseCron('0 0 */2 * 2', new Date('2026-12-20T00:00:00Z'))!.toISOString()).toBe('2026-12-29T00:00:00.000Z')
    // And the other way round: the 10th, on even weekdays (Sun, Tue, Thu, Sat).
    expect(parseCron('0 0 10 * */2', new Date('2026-06-01T00:00:00Z'))!.toISOString()).toBe('2026-09-10T00:00:00.000Z')
  })

  test('named months, nicknames (@midnight, @annually, @weekly), and 6-field leading-zero seconds', () => {
    const ref = new Date('2026-01-15T10:30:00Z')
    expect(parseCron('@midnight', ref)?.toISOString()).toBe('2026-01-16T00:00:00.000Z')
    expect(parseCron('@annually', ref)?.toISOString()).toBe('2027-01-01T00:00:00.000Z')
    expect(parseCron('@weekly', ref)?.toISOString()).toBe('2026-01-18T00:00:00.000Z')
    expect(parseCron('0 0 15 FEB,dec *', ref)?.toISOString()).toBe('2026-02-15T00:00:00.000Z')
    expect(parseCron('0 0 15 february *', ref)?.toISOString()).toBe('2026-02-15T00:00:00.000Z')
    // 6-field with leading 0 is valid; non-zero seconds field throws
    expect(parseCron('0 45 10 * * *', ref)?.toISOString()).toBe('2026-01-15T10:45:00.000Z')
    expect(() => parseCron('30 45 10 * * *', ref)).toThrow(/runs on seconds/)
    expect(() => parseCron('* * * * * *', ref)).toThrow(/runs on seconds/)
  })

  test('rejects Quartz syntax, bad names, invalid steps, out-of-range dow 8, and invalid relativeDate', () => {
    const ref = new Date('2026-01-01T00:00:00Z')
    const invalidExprs = [
      '0 0 1W * *',
      '0 0 * * 1#2',
      '0 0 L * *',
      '0 0 ? * *',
      '0 0 * * 8',
      '0 0 * FOOBAR *',
      '0 0 * * FUNDAY',
      '0 0 * * FRI-MON', // 5-1 inverted
      '0/0 * * * *',
      '1-5/0 * * * *',
      '1,,2 * * * *',
      '0-60 * * * *',
    ]
    for (const expr of invalidExprs) {
      expect(() => parseCron(expr, ref)).toThrow()
    }

    expect(() => parseCron('* * * * *', Number.NaN)).toThrow(/Invalid date/)
    expect(() => parseCron('* * * * *', Number.POSITIVE_INFINITY)).toThrow(/Invalid date/)
    expect(() => parseCron('* * * * *', new Date('not-a-date'))).toThrow(/Invalid date/)
  })

  test('timezone & DST boundaries: US spring-forward skips nonexistent 02:30 and fall-back hits 01:30 twice', () => {
    // America/New_York spring-forward 2026-03-08: 02:00 EST (07:00Z) jumps to 03:00 EDT (07:00Z)
    // 02:30 local does NOT exist on March 8 -> next fire is March 9 02:30 EDT (06:30Z)
    const beforeSpring = new Date('2026-03-08T06:00:00.000Z') // 01:00 EST
    const skipNonexistent = parseCron('30 2 * * *', beforeSpring, { tz: 'America/New_York' })
    expect(skipNonexistent?.toISOString()).toBe('2026-03-09T06:30:00.000Z')

    // 03:00 local DOES exist right after spring-forward at 07:00Z (not 08:00Z!)
    const afterJump = parseCron('0 3 * * *', beforeSpring, { tz: 'America/New_York' })
    expect(afterJump?.toISOString()).toBe('2026-03-08T07:00:00.000Z')

    // America/New_York fall-back 2026-11-01: 02:00 EDT (06:00Z) falls back to 01:00 EST (06:00Z)
    // 01:30 happens at 05:30Z (EDT) AND again at 06:30Z (EST)
    const beforeFall = new Date('2026-11-01T05:00:00.000Z') // 01:00 EDT
    const first0130 = parseCron('30 1 * * *', beforeFall, { tz: 'America/New_York' })
    expect(first0130?.toISOString()).toBe('2026-11-01T05:30:00.000Z')
    const second0130 = parseCron('30 1 * * *', first0130!, { tz: 'America/New_York' })
    expect(second0130?.toISOString()).toBe('2026-11-01T06:30:00.000Z')
  })

  test('non-whole-hour offset timezones (Asia/Kolkata UTC+5:30, Asia/Kathmandu UTC+5:45) and positive/negative month rollovers', () => {
    // 09:00 IST (UTC+5:30) = 03:30 UTC
    const kolkata = parseCron('0 9 * * *', new Date('2026-06-10T00:00:00.000Z'), { tz: 'Asia/Kolkata' })
    expect(kolkata?.toISOString()).toBe('2026-06-10T03:30:00.000Z')

    // 09:00 NPT (UTC+5:45) = 03:15 UTC
    const kathmandu = parseCron('0 9 * * *', new Date('2026-06-10T00:00:00.000Z'), { tz: 'Asia/Kathmandu' })
    expect(kathmandu?.toISOString()).toBe('2026-06-10T03:15:00.000Z')

    // 00:00 on 1st of March in Asia/Tokyo (UTC+9) = 2026-02-28T15:00:00.000Z
    const tokyo = parseCron('0 0 1 3 *', new Date('2026-02-28T14:00:00.000Z'), { tz: 'Asia/Tokyo' })
    expect(tokyo?.toISOString()).toBe('2026-02-28T15:00:00.000Z')

    // 09:00 on 1st of March in America/Los_Angeles (UTC-8 in March before DST) = 2026-03-01T17:00:00.000Z
    const la = parseCron('0 9 1 3 *', new Date('2026-02-28T20:00:00.000Z'), { tz: 'America/Los_Angeles' })
    expect(la?.toISOString()).toBe('2026-03-01T17:00:00.000Z')
  })
})
