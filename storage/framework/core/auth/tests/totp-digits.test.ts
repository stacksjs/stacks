import { describe, expect, test } from 'bun:test'
import { totpDigits } from '../src/two-factor-recovery-codes'

/**
 * A correct authenticator code typed as the app shows it (`123 456`) or pasted
 * with a trailing space went to the recovery-code path, which rejected it and
 * counted a failed attempt.
 */
describe('totpDigits', () => {
  test('reads a code with spaces, dashes or surrounding whitespace as its six digits', () => {
    expect(totpDigits('123456')).toBe('123456')
    expect(totpDigits('123 456')).toBe('123456')
    expect(totpDigits(' 123456 ')).toBe('123456')
    expect(totpDigits('123-456')).toBe('123456')
  })

  test('leaves recovery codes and other lengths to the recovery path', () => {
    expect(totpDigits('a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4')).toBeNull()
    expect(totpDigits('12345')).toBeNull()
    expect(totpDigits('1234567')).toBeNull()
  })
})
