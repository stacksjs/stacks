import { describe, expect, it } from 'bun:test'
import {
  excludeIf,
  excludeUnless,
  prohibited,
  prohibitedIf,
  prohibitedUnless,
  requiredIf,
  requiredUnless,
  requiredWith,
  requiredWithAll,
  requiredWithout,
  requiredWithoutAll,
  schema,
  validate,
} from '../src'

describe('Conditional validation rules', () => {
  it('enforces prohibited(), prohibitedIf(), and prohibitedUnless()', async () => {
    const s = schema.object({
      role: schema.string(),
      legacy_token: schema.string().prohibited(),
      admin_key: schema.string().prohibitedIf('role', 'guest'),
      audit_note: schema.string().prohibitedUnless('role', (r: unknown) => r === 'admin'),
    })

    // Valid: guest omits prohibited fields
    expect(s.validate({ role: 'guest' }).valid).toBe(true)

    // Failing prohibited()
    const badLegacy = s.validate({ role: 'admin', legacy_token: 'abc' })
    expect(badLegacy.valid).toBe(false)
    expect((badLegacy.errors as Record<string, unknown>).legacy_token).toBeDefined()

    // Failing prohibitedIf()
    const badGuest = s.validate({ role: 'guest', admin_key: 'secret' })
    expect(badGuest.valid).toBe(false)
    expect((badGuest.errors as Record<string, unknown>).admin_key).toBeDefined()

    // Allowed when prohibitedIf doesn't match and prohibitedUnless matches
    expect(s.validate({ role: 'admin', admin_key: 'secret', audit_note: 'ok' }).valid).toBe(true)

    // Failing prohibitedUnless()
    const badAudit = s.validate({ role: 'editor', audit_note: 'not allowed' })
    expect(badAudit.valid).toBe(false)
    expect((badAudit.errors as Record<string, unknown>).audit_note).toBeDefined()

    // Standalone helper form
    const standalone = await validate(
      { mode: 'auto' },
      {
        mode: schema.string(),
        manual_override: prohibitedIf('mode', 'auto'),
        internal_flag: prohibited(),
        custom_rule: prohibitedUnless('mode', 'manual'),
      },
    )
    expect(standalone).toEqual({ mode: 'auto' })
  })

  it('enforces excludeIf() and excludeUnless() — skips validation and omits from validated output', async () => {
    const validated1 = await validate(
      { has_coupon: false, coupon_code: 'x', plan: 'free', billing_email: 'not-an-email' },
      {
        has_coupon: schema.boolean(),
        coupon_code: schema.string().min(5).excludeIf('has_coupon', false),
        plan: schema.string(),
        billing_email: schema.string().email().excludeUnless('plan', 'pro'),
      },
    )

    // Both excluded fields skipped validation despite invalid values AND were omitted
    expect(validated1).toEqual({ has_coupon: false, plan: 'free' })
    expect('coupon_code' in validated1).toBe(false)
    expect('billing_email' in validated1).toBe(false)

    // When NOT excluded, validation runs and fields are included
    const validated2 = await validate(
      { has_coupon: true, coupon_code: 'SAVE20', plan: 'pro', billing_email: 'pay@example.com' },
      {
        has_coupon: schema.boolean(),
        coupon_code: schema.string().min(5).excludeIf('has_coupon', false),
        plan: schema.string(),
        billing_email: schema.string().email().excludeUnless('plan', 'pro'),
      },
    )
    expect(validated2).toEqual({
      has_coupon: true,
      coupon_code: 'SAVE20',
      plan: 'pro',
      billing_email: 'pay@example.com',
    })

    // Standalone exclude helpers
    const standalone = await validate(
      { skip: true, a: 'drop-me', keep: false, b: 'also-drop' },
      {
        skip: schema.boolean(),
        a: excludeIf('skip', true),
        keep: schema.boolean(),
        b: excludeUnless('keep', true),
      },
    )
    expect(standalone).toEqual({ skip: true, keep: false })
  })

  it('enforces requiredIf(), requiredUnless(), requiredWith(), requiredWithAll(), requiredWithout(), requiredWithoutAll()', () => {
    const s = schema.object({
      type: schema.string(),
      company: schema.string().requiredIf('type', 'business'),
      reason: schema.string().requiredUnless('type', 'standard'),
      first_name: schema.string(),
      last_name: schema.string(),
      full_label: schema.string().requiredWith('first_name', 'last_name'),
      both_label: schema.string().requiredWithAll('first_name', 'last_name'),
      email: schema.string(),
      phone: schema.string(),
      backup_contact: schema.string().requiredWithout('email'),
      any_contact: schema.string().requiredWithoutAll('email', 'phone'),
    })

    // Missing requiredIf (company) & requiredUnless (reason) & requiredWithout (backup_contact) & requiredWithoutAll (any_contact)
    const r1 = s.validate({ type: 'business' })
    expect(r1.valid).toBe(false)
    const e1 = r1.errors as Record<string, unknown>
    expect(e1.company).toBeDefined()
    expect(e1.reason).toBeDefined()
    expect(e1.backup_contact).toBeDefined()
    expect(e1.any_contact).toBeDefined()
    expect(e1.full_label).toBeUndefined()
    expect(e1.both_label).toBeUndefined()

    // Providing first_name triggers requiredWith (full_label) but NOT requiredWithAll (both_label)
    const r2 = s.validate({
      type: 'standard',
      email: 'a@b.com',
      first_name: 'Ada',
    })
    expect(r2.valid).toBe(false)
    const e2 = r2.errors as Record<string, unknown>
    expect(e2.full_label).toBeDefined()
    expect(e2.both_label).toBeUndefined()
    expect(e2.backup_contact).toBeUndefined()
    expect(e2.any_contact).toBeUndefined()

    // Providing both first_name and last_name triggers both_label too
    const r3 = s.validate({
      type: 'standard',
      email: 'a@b.com',
      first_name: 'Ada',
      last_name: 'Lovelace',
      full_label: 'Ada Lovelace',
    })
    expect(r3.valid).toBe(false)
    expect((r3.errors as Record<string, unknown>).both_label).toBeDefined()

    // All satisfied
    expect(s.validate({
      type: 'standard',
      email: 'a@b.com',
      first_name: 'Ada',
      last_name: 'Lovelace',
      full_label: 'Ada Lovelace',
      both_label: 'AL',
    }).valid).toBe(true)

    // Standalone helpers
    const standaloneSchema = schema.object({
      a: schema.string(),
      b: requiredIf('a', 'yes'),
      c: requiredUnless('a', 'skip'),
      d: requiredWith('a'),
      e: requiredWithAll('a'),
      f: requiredWithout('a'),
      g: requiredWithoutAll('a'),
    })
    expect(standaloneSchema.validate({ a: 'yes', b: '1', c: '1', d: '1', e: '1' }).valid).toBe(true)
    expect(standaloneSchema.validate({}).valid).toBe(false)
  })
})
