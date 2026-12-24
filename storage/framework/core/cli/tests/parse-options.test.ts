import { describe, expect, test } from 'bun:test'
import { parseEnumOption, parseIntOption, parseNumberOption, parseOptionalIntOption, parseOptionalNumberOption } from '../src/parse'

describe('parseIntOption & parseNumberOption', () => {
  test('parses valid integers and rejects empty, boolean, float, and scientific inputs', () => {
    expect(parseIntOption('120', { name: 'seconds', min: 1, max: 600 })).toBe(120)
    expect(parseIntOption(60, { name: 'seconds', min: 1, max: 600 })).toBe(60)
    expect(parseIntOption(undefined, { name: 'seconds', fallback: 30 })).toBe(30)

    for (const bad of ['', '  ', '1e2', '12.5', true, false, null, Number.NaN, 0, 601])
      expect(() => parseIntOption(bad, { name: 'seconds', min: 1, max: 600 })).toThrow(RangeError)
  })

  test('parses valid finite numbers and rejects empty, boolean, scientific, and out-of-range inputs', () => {
    expect(parseNumberOption('12.5', { name: 'gain', min: 0, max: 100 })).toBe(12.5)
    expect(parseNumberOption(-0.5, { name: 'gain', min: -1, max: 1 })).toBe(-0.5)
    expect(parseNumberOption(undefined, { name: 'gain', fallback: 1 })).toBe(1)

    for (const bad of ['', '   ', '1e2', true, false, null, Number.NaN, Number.POSITIVE_INFINITY, 101])
      expect(() => parseNumberOption(bad, { name: 'gain', min: 0, max: 100 })).toThrow(RangeError)
  })

  test('parses optional numeric options and strict enum options', () => {
    expect(parseOptionalIntOption(undefined, { name: 'delay', min: 0, max: 1000 })).toBeUndefined()
    expect(parseOptionalIntOption('250', { name: 'delay', min: 0, max: 1000 })).toBe(250)
    expect(parseOptionalNumberOption(undefined, { name: 'voltage', min: 0, max: 60 })).toBeUndefined()
    expect(parseOptionalNumberOption('22.2', { name: 'voltage', min: 0, max: 60 })).toBe(22.2)

    const modes = ['nominal', 'fault'] as const
    expect(parseEnumOption(undefined, modes, { name: 'scenario', fallback: 'nominal' })).toBe('nominal')
    expect(parseEnumOption('fault', modes, { name: 'scenario' })).toBe('fault')
    expect(() => parseEnumOption('other', modes, { name: 'scenario' })).toThrow(RangeError)
    expect(() => parseEnumOption(undefined, modes, { name: 'scenario' })).toThrow(RangeError)
  })
})
