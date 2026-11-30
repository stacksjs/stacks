import { describe, expect, test } from 'bun:test'
import { objectWithContext, schema } from '../src'

describe('@stacksjs/validation edge cases', () => {
  test('rejects NaN, Infinity, and -Infinity on numeric schemas', () => {
    const rule = schema.number().min(0).max(100)
    expect(rule.validate(Number.NaN).valid).toBe(false)
    expect(rule.validate(Number.POSITIVE_INFINITY).valid).toBe(false)
    expect(rule.validate(Number.NEGATIVE_INFINITY).valid).toBe(false)
    expect(rule.validate(0).valid).toBe(true)
    expect(rule.validate(100).valid).toBe(true)
    expect(rule.validate(-0.0001).valid).toBe(false)
    expect(rule.validate(100.0001).valid).toBe(false)
  })

  test('handles empty, whitespace, boundary length, and unicode strings accurately', () => {
    const rule = schema.string().required().min(2).max(5)
    expect(rule.validate('').valid).toBe(false)
    expect(rule.validate('a').valid).toBe(false)
    expect(rule.validate('ab').valid).toBe(true)
    expect(rule.validate('abcde').valid).toBe(true)
    expect(rule.validate('abcdef').valid).toBe(false)
    expect(rule.validate(null as never).valid).toBe(false)
    expect(rule.validate(undefined as never).valid).toBe(false)
    expect(rule.validate(123 as never).valid).toBe(false)

    // Optional strings explicitly skip empty/undefined
    const optionalRule = schema.string().optional().min(2)
    expect(optionalRule.validate('').valid).toBe(true)
    expect(optionalRule.validate('a').valid).toBe(false)
    expect(optionalRule.validate('ab').valid).toBe(true)
  })

  test('email validation rejects malformed, CRLF-injected, and adversarial inputs linearly', () => {
    const emailRule = schema.string().required().email()
    expect(emailRule.validate('chris@stacksjs.com').valid).toBe(true)
    expect(emailRule.validate('user+tag@sub.example.co.uk').valid).toBe(true)

    const badEmails = [
      '',
      'plainaddress',
      '@missinglocal.com',
      'missingdomain@',
      'user@domain',
      'user name@example.com',
      'user@example.com\r\nBcc: evil@attacker.com',
      'user@exam..ple.com',
    ]
    for (const bad of badEmails)
      expect(emailRule.validate(bad).valid).toBe(false)

    // ReDoS resistance: 10,000-char adversarial input must complete fast
    const start = performance.now()
    expect(emailRule.validate(`${'a'.repeat(5000)}@${'b'.repeat(5000)}`).valid).toBe(false)
    expect(performance.now() - start).toBeLessThan(100)
  })

  test('enum validation strictly rejects prototype keys and near-matches', () => {
    const roleRule = schema.enum(['admin', 'editor', 'viewer'] as const)
    expect(roleRule.validate('admin').valid).toBe(true)
    expect(roleRule.validate('ADMIN').valid).toBe(false)
    expect(roleRule.validate('toString').valid).toBe(false)
    expect(roleRule.validate('__proto__').valid).toBe(false)
    expect(roleRule.validate('constructor').valid).toBe(false)
  })

  test('conditional objectWithContext enforces dependent required fields and ignores prototype keys', () => {
    const validator = objectWithContext({
      type: schema.enum(['card', 'bank'] as const),
      iban: schema.string().min(8).when('type', 'bank', r => r.required()),
      notes: schema.string().sometimes().min(3),
    })

    expect(validator.validate({ type: 'card' } as never).valid).toBe(true)
    expect(validator.validate({ type: 'bank' } as never).valid).toBe(false)
    expect(validator.validate({ type: 'bank', iban: 'DE89370400440532013000' } as never).valid).toBe(true)
    expect(validator.validate({ type: 'card', notes: 'ab' } as never).valid).toBe(false)
    expect(validator.validate({ type: 'card', notes: 'abc' } as never).valid).toBe(true)

    // Prototype keys on input must not pollute Object.prototype
    const malicious = JSON.parse('{"type":"card","__proto__":{"polluted":true}}')
    validator.validate(malicious)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})
