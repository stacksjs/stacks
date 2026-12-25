import { describe, expect, test } from 'bun:test'
import { parseNaturalDate } from '../src/natural'

describe('parseNaturalDate', () => {
  const base = new Date(2026, 11, 25, 10, 0, 0, 0) // Fri Dec 25 2026 10:00 local

  test('parses relative offsets and named shortcuts', () => {
    const in2h = parseNaturalDate('in 2 hours', base)!
    expect(in2h.getHours()).toBe(12)

    const tmr = parseNaturalDate('tomorrow 9:30am', base)!
    expect(tmr.getDate()).toBe(26)
    expect(tmr.getHours()).toBe(9)
    expect(tmr.getMinutes()).toBe(30)

    const nextWeek = parseNaturalDate('next week', base)!
    expect(nextWeek.getDay()).toBe(1) // Monday
    expect(nextWeek.getHours()).toBe(9)
  })

  test('parses weekdays, month dates, and bare times', () => {
    const tue = parseNaturalDate('next tue 2pm', base)!
    expect(tue.getDay()).toBe(2)
    expect(tue.getHours()).toBe(14)

    const jan = parseNaturalDate('jan 15 8am', base)!
    expect(jan.getFullYear()).toBe(2027)
    expect(jan.getMonth()).toBe(0)
    expect(jan.getDate()).toBe(15)
    expect(jan.getHours()).toBe(8)

    expect(parseNaturalDate('nonsense input', base)).toBeNull()
  })
})
