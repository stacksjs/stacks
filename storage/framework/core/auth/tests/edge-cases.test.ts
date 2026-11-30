import { describe, expect, test } from 'bun:test'
import { parseBearerToken } from '@stacksjs/router/middleware'
import { check as verifyPassword, make as hashPassword, timingSafeEqualString } from '@stacksjs/security'

describe('@stacksjs/auth security edge cases', () => {
  test('parseBearerToken handles case-insensitivity and rejects malformed/injected headers', () => {
    expect(parseBearerToken('Bearer tok_123.abc-XYZ')).toBe('tok_123.abc-XYZ')
    expect(parseBearerToken('bearer tok_lower')).toBe('tok_lower')
    expect(parseBearerToken('BEARER   tok_spaces')).toBe('tok_spaces')

    const invalid = [
      null,
      undefined,
      '',
      '   ',
      'Bearer',
      'Bearer   ',
      'Basic dXNlcjpwYXNz',
      'Token abc123',
      'Bearer two tokens',
      'Bearer tok\r\nX-Injected: 1',
      'Bearer tok\0null',
    ]
    for (const bad of invalid)
      expect(parseBearerToken(bad as string | null)).toBeNull()
  })

  test('password hashing handles unicode, long (>72 byte) passwords, and rejects wrong/empty inputs', async () => {
    const longPrefix = 'a'.repeat(80)
    const p1 = `${longPrefix}1`
    const p2 = `${longPrefix}2`

    const hashed1 = await hashPassword(p1)
    expect(hashed1).not.toBe(p1)
    expect(await verifyPassword(p1, hashed1)).toBe(true)
    // Must distinguish passwords differing past byte 72 (no silent bcrypt 72-byte truncation collision)
    expect(await verifyPassword(p2, hashed1)).toBe(false)
    expect(await verifyPassword('', hashed1)).toBe(false)

    const unicodePw = 'pässwörd-🔐-日本語-2026!'
    const hashedUnicode = await hashPassword(unicodePw)
    expect(await verifyPassword(unicodePw, hashedUnicode)).toBe(true)
    expect(await verifyPassword(`${unicodePw}!`, hashedUnicode)).toBe(false)
  })

  test('timingSafeEqualString handles equal, unequal, empty, and multi-byte unicode strings accurately', () => {
    expect(timingSafeEqualString('', '')).toBe(true)
    expect(timingSafeEqualString('abc', 'abc')).toBe(true)
    expect(timingSafeEqualString('abc', 'abd')).toBe(false)
    expect(timingSafeEqualString('abc', 'abcd')).toBe(false)
    expect(timingSafeEqualString('é'.repeat(8), 'è'.repeat(8))).toBe(false)
    expect(timingSafeEqualString('é'.repeat(8), 'x'.repeat(8))).toBe(false)
  })
})
