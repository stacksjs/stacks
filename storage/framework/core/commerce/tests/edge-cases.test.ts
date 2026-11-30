import { describe, expect, test } from 'bun:test'
import {
  allocateByWeight,
  allocateSequentialShares,
  currencyExponent,
  decimalToMinor,
  formatCurrency,
  minorToDecimal,
  minorToMajor,
  moneyInputError,
  parseMoneyInput,
  PriceFormatError,
  splitEvenly,
} from '../src'

describe('@stacksjs/commerce money & integer-split edge cases', () => {
  test('decimalToMinor avoids IEEE-754 rounding bugs and rejects invalid formats, overflow, and bad exponents', () => {
    // Classic float trap: Math.round(1.005 * 100) === 100 in float, must be 101 in exact BigInt math
    expect(decimalToMinor('1.005', 2)).toBe(101)
    expect(decimalToMinor('19.99', 2)).toBe(1999)
    expect(decimalToMinor('.5', 2)).toBe(50)
    expect(decimalToMinor('', 2)).toBeNull()
    expect(decimalToMinor(null, 2)).toBeNull()
    expect(decimalToMinor('1999', 0)).toBe(1999)

    for (const bad of ['-10.00', '1,000.00', '1e5', 'abc', '.', '$19.99', '99999999999999999999']) {
      expect(() => decimalToMinor(bad, 2)).toThrow(PriceFormatError)
    }
    expect(() => decimalToMinor('10.00', -1)).toThrow(PriceFormatError)
    expect(() => decimalToMinor('10.00', 1.5)).toThrow(PriceFormatError)
    expect(() => minorToDecimal(100, -1)).toThrow(PriceFormatError)
  })

  test('currencyExponent, minorToMajor, formatCurrency, and parseMoneyInput handle JPY (0), USD (2), KWD (3), and extreme values', () => {
    expect(currencyExponent('JPY')).toBe(0)
    expect(currencyExponent('USD')).toBe(2)
    expect(currencyExponent('KWD')).toBe(3)
    expect(currencyExponent('INVALID_CODE')).toBe(2)

    expect(minorToMajor(1999, 'USD')).toBe(19.99)
    expect(minorToMajor(1999, 'JPY')).toBe(1999)
    expect(minorToMajor(1999, 'KWD')).toBe(1.999)
    expect(minorToMajor(1e25, 'USD')).toBe(0) // out-of-safe-integer range fails safely
    expect(minorToMajor(Number.NaN, 'USD')).toBe(0)

    expect(formatCurrency(1999, 'USD', 'en-US')).toBe('$19.99')
    expect(formatCurrency(1999, 'INVALID_CODE', 'en-US')).toBe('19.99 INVALID_CODE')

    expect(moneyInputError('19.999', 'USD')).toContain('at most 2')
    expect(moneyInputError('10.5', 'JPY')).toContain('no decimal places')
    expect(parseMoneyInput('19.99', 'USD', { min: 100, max: 5000 })).toBe(1999)
    expect(parseMoneyInput('', 'USD', { required: false })).toBeNull()
    expect(() => parseMoneyInput('0.50', 'USD', { min: 100 })).toThrow(PriceFormatError)
  })

  test('splitEvenly, allocateByWeight, and allocateSequentialShares conserve every cent deterministically', () => {
    expect(splitEvenly(1000, 3)).toEqual([334, 333, 333])
    expect(splitEvenly(0, 3)).toEqual([0, 0, 0])
    expect(splitEvenly(100, 0)).toEqual([])
    expect(splitEvenly(100, -2)).toEqual([])
    expect(splitEvenly(10.5, 2)).toEqual([])

    // Largest-remainder Hamilton method conserves total across huge weights without float loss
    const weighted = allocateByWeight(100, [1, 1, 1])
    expect(weighted).toEqual([34, 33, 33])
    expect(allocateByWeight(100, [0, 0])).toBeNull()
    expect(allocateByWeight(-1, [1, 1])).toBeNull()
    expect(allocateByWeight(100, [1, -1])).toBeNull()

    // Sequential shares across balances sum exactly to original party balances
    const balances = [{ id: 'a', cents: 600 }, { id: 'b', cents: 400 }]
    const shares = [334, 333, 333]
    const s0 = allocateSequentialShares(balances, shares, 0)
    const s1 = allocateSequentialShares(balances, shares, 1)
    const s2 = allocateSequentialShares(balances, shares, 2)
    const totalA = [s0, s1, s2].flatMap(s => s ?? []).filter(r => r.id === 'a').reduce((acc, r) => acc + r.cents, 0)
    const totalB = [s0, s1, s2].flatMap(s => s ?? []).filter(r => r.id === 'b').reduce((acc, r) => acc + r.cents, 0)
    expect(totalA).toBe(600)
    expect(totalB).toBe(400)
    expect(allocateSequentialShares(balances, [500], 0)).toBeNull() // sum mismatch
    expect(allocateSequentialShares(balances, shares, 99)).toBeNull() // out of bounds
  })
})
