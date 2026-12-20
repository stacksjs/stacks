import { describe, expect, it } from 'bun:test'
import { coerceFiniteNumber, parseStrictFiniteNumber } from '../src/guards'

describe('numeric guards', () => {
  it('read decimal strings, including the forms Number() accepts', () => {
    for (const [raw, value] of [['42', 42], [' -3.5 ', -3.5], ['.5', 0.5], ['+7', 7], ['1e3', 1000]] as const)
      expect(parseStrictFiniteNumber(raw), raw).toBe(value)
  })

  it('refuse hex, binary and octal literals that Number() would read', () => {
    for (const raw of ['0x10', '0b101', '0o17', 'Infinity', '1_000'])
      expect(parseStrictFiniteNumber(raw), raw).toBeNull()
    expect(coerceFiniteNumber('0x10', 5)).toBe(5)
  })
})
