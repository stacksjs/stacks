import { describe, expect, it, test } from 'bun:test'
import { format } from '../src/format'
import { parse } from '../src/parse'

test('format separators are literals, not regular expression operators', () => {
  expect(() => parse('2024x06x15', 'YYYY.MM.DD')).toThrow()
  const value = parse('2024.06.15 (14:30)', 'YYYY.MM.DD (HH:mm)')
  expect([value.getFullYear(), value.getMonth(), value.getDate(), value.getHours(), value.getMinutes()]).toEqual([2024, 5, 15, 14, 30])
  expect(parse('2024+06+15', 'YYYY+MM+DD').getDate()).toBe(15)
  expect(() => parse('2024.06.15 14:30', 'YYYY.MM.DD (HH:mm)')).toThrow()
})

describe('format() literals', () => {
  it('prints bracketed text as written, the way parse() reads it', () => {
    const date = new Date(Date.UTC(2024, 5, 15, 14, 30))
    expect(format(date, '[Due] YYYY-MM-DD', { tz: 'UTC' })).toBe('Due 2024-06-15')
    expect(format(date, 'YYYY-MM-DD [at] HH:mm', { tz: 'UTC' })).toBe('2024-06-15 at 14:30')
    expect(parse('2024-06-15 at 14:30', 'YYYY-MM-DD [at] HH:mm').getMinutes()).toBe(30)
  })
})
