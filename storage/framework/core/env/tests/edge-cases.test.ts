import { describe, expect, test } from 'bun:test'
import {
  decryptValue,
  encryptValue,
  generateKeypair,
  isValidPublicKey,
  parse,
  publicKeyMatchesPrivateKey,
} from '../src'

describe('@stacksjs/env X25519 encryption & parser edge cases', () => {
  test('parse ignores prototype keys (__proto__, constructor, prototype) and does not expand Object.prototype properties', () => {
    const src = [
      '__proto__=polluted',
      'constructor=polluted',
      'prototype=polluted',
      'SAFE=ok',
      'PROTO_REF=${toString}',
      'CTOR_DEFAULT=${constructor:-fallback}',
      'MISSING_ALT=${NO_SUCH_VAR:+alt}',
      'SET_ALT=${SAFE:+present}',
      'EMPTY=',
      'EMPTY_COLON=${EMPTY:-used-default}',
      'EMPTY_NO_COLON=${EMPTY-not-used}',
    ].join('\n')

    const { parsed, errors } = parse(src, { processEnv: {} })
    expect(errors).toEqual([])
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.hasOwn(parsed, '__proto__')).toBe(false)
    expect(Object.hasOwn(parsed, 'constructor')).toBe(false)
    expect(parsed.SAFE).toBe('ok')
    expect(parsed.PROTO_REF).toBe('')
    expect(parsed.CTOR_DEFAULT).toBe('fallback')
    expect(parsed.MISSING_ALT).toBe('')
    expect(parsed.SET_ALT).toBe('present')
    expect(parsed.EMPTY_COLON).toBe('used-default')
    expect(parsed.EMPTY_NO_COLON).toBe('')
  })

  test('encrypted values round-trip with X25519 keypair, validate key matching, and fail closed with wrong/missing key', () => {
    const keys = generateKeypair()
    const wrongKeys = generateKeypair()
    expect(isValidPublicKey(keys.publicKey)).toBe(true)
    expect(isValidPublicKey('not-a-key')).toBe(false)
    expect(publicKeyMatchesPrivateKey(keys.publicKey, keys.privateKey)).toBe(true)
    expect(publicKeyMatchesPrivateKey(keys.publicKey, wrongKeys.privateKey)).toBe(false)

    const secret = 'super-secret-db-password-!@#'
    const ciphertext = encryptValue(secret, keys.publicKey)
    expect(ciphertext.startsWith('encrypted:v2:')).toBe(true)
    expect(decryptValue(ciphertext, keys.privateKey)).toBe(secret)

    // Tampering a byte in the v2 envelope must fail authentication
    const tampered = `${ciphertext.slice(0, -2)}AA`
    expect(() => decryptValue(tampered, keys.privateKey)).toThrow()

    // Without key -> skippedEncrypted, never leaked into parsed
    const noKey = parse(`DB_PASS=${ciphertext}\nAPP_NAME=Stacks`, { processEnv: {} })
    expect(noKey.skippedEncrypted).toContain('DB_PASS')
    expect(noKey.parsed.DB_PASS).toBeUndefined()
    expect(noKey.parsed.APP_NAME).toBe('Stacks')

    // With wrong key -> error recorded & skippedEncrypted
    const badKey = parse(`DB_PASS=${ciphertext}`, { privateKey: wrongKeys.privateKey, processEnv: {} })
    expect(badKey.skippedEncrypted).toContain('DB_PASS')
    expect(badKey.errors.length).toBeGreaterThan(0)
    expect(badKey.parsed.DB_PASS).toBeUndefined()

    // With right key -> decrypted cleanly (also supports short enc: alias)
    const shortAlias = `enc:${ciphertext.slice('encrypted:'.length)}`
    const good = parse(`DB_PASS=${shortAlias}`, { privateKey: keys.privateKey, processEnv: {} })
    expect(good.errors).toEqual([])
    expect(good.parsed.DB_PASS).toBe(secret)
  })
})
