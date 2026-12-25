import { afterEach, describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import {
  clearRegisteredValidators,
  clearValidatorResolverCache,
  resolveFieldCustomValidators,
} from '../src/index'

const defaultsRoot = join(import.meta.dir, '../../../defaults')

afterEach(() => {
  clearRegisteredValidators()
  clearValidatorResolverCache()
})

async function runBuiltin(spec: string, value: unknown, field = 'value') {
  const [resolved] = await resolveFieldCustomValidators(spec, { defaultsRoot })
  if (!resolved)
    throw new Error(`Expected built-in validator to resolve for "${spec}"`)

  const ctx = {
    field,
    data: { [field]: value },
    args: resolved.args,
  }
  const normalized = resolved.validator.transform
    ? await resolved.validator.transform(value as never, ctx)
    : value
  const outcome = await resolved.validator.validate(normalized as never, { ...ctx, data: { [field]: normalized } })
  return { name: resolved.validator.name, normalized, outcome }
}

describe('built-in Slug validator', () => {
  it('normalizes case/whitespace and enforces lowercase hyphenated slugs', async () => {
    const ok = await runBuiltin('slug', '  Hello-World-2026  ', 'slug')
    expect(ok.name).toBe('Slug')
    expect(ok.normalized).toBe('hello-world-2026')
    expect(ok.outcome).toBe(true)

    expect((await runBuiltin('Slug:3,10', 'ab', 'slug')).outcome).toContain('at least 3')
    expect((await runBuiltin('Slug:3,10', 'too-long-slug-value', 'slug')).outcome).toContain('at most 10')
    expect((await runBuiltin('Slug', '-leading', 'slug')).outcome).toContain('lowercase letters')
    expect((await runBuiltin('Slug', 'trailing-', 'slug')).outcome).toContain('lowercase letters')
    expect((await runBuiltin('Slug', 'double--dash', 'slug')).outcome).toContain('lowercase letters')
    expect((await runBuiltin('Slug', 'has space', 'slug')).outcome).toContain('lowercase letters')
    expect((await runBuiltin('Slug', '../escape', 'slug')).outcome).toContain('lowercase letters')
  })

  it('rejects malformed length configuration arguments', async () => {
    await expect(runBuiltin('Slug:abc', 'valid')).rejects.toThrow('positive integer')
    await expect(runBuiltin('Slug:10,5', 'valid')).rejects.toThrow('cannot exceed')
  })
})

describe('built-in SafeUrl validator', () => {
  it('accepts http/https URLs and blocks dangerous schemes and control chars', async () => {
    const ok = await runBuiltin('safe-url', '  https://stacksjs.com/docs?q=1  ', 'website')
    expect(ok.name).toBe('SafeUrl')
    expect(ok.normalized).toBe('https://stacksjs.com/docs?q=1')
    expect(ok.outcome).toBe(true)
    expect((await runBuiltin('SafeUrl', 'http://example.com', 'website')).outcome).toBe(true)

    expect((await runBuiltin('SafeUrl', 'javascript:alert(1)', 'website')).outcome).toContain('http or https')
    expect((await runBuiltin('SafeUrl', 'data:text/html,<script>alert(1)</script>', 'website')).outcome).toContain('http or https')
    expect((await runBuiltin('SafeUrl', 'file:///etc/passwd', 'website')).outcome).toContain('http or https')
    expect((await runBuiltin('SafeUrl', 'https://example.com/\nheader', 'website')).outcome).toContain('valid URL')
    expect((await runBuiltin('SafeUrl:https', 'http://example.com', 'website')).outcome).toContain('https protocol')
  })

  it('blocks localhost, loopback, private IPv4/IPv6, and IPv4-mapped SSRF targets when public is set', async () => {
    expect((await runBuiltin('SafeUrl:https,public', 'https://example.com/hook', 'webhook_url')).outcome).toBe(true)

    const blocked = [
      'https://localhost/hook',
      'https://api.localhost/hook',
      'https://service.local/hook',
      'https://metadata.internal/hook',
      'https://127.0.0.1/hook',
      'https://10.0.0.5/hook',
      'https://172.16.0.1/hook',
      'https://192.168.1.10/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://100.64.0.1/hook',
      'https://[::1]/hook',
      'https://[fc00::1]/hook',
      'https://[fe80::1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::ffff:169.254.169.254]/hook',
    ]
    for (const candidate of blocked) {
      expect((await runBuiltin('SafeUrl:https,public', candidate, 'webhook_url')).outcome, candidate).toContain('public host')
    }
  })

  it('rejects unknown SafeUrl options', async () => {
    await expect(runBuiltin('SafeUrl:htps', 'https://example.com')).rejects.toThrow('unknown option')
  })
})

describe('built-in Timezone validator', () => {
  it('accepts valid IANA timezones and rejects unknown zones or bare offsets', async () => {
    const ok = await runBuiltin('timezone', '  America/New_York  ', 'timezone')
    expect(ok.name).toBe('Timezone')
    expect(ok.normalized).toBe('America/New_York')
    expect(ok.outcome).toBe(true)
    expect((await runBuiltin('Timezone', 'UTC', 'timezone')).outcome).toBe(true)
    expect((await runBuiltin('Timezone', 'Asia/Manila', 'timezone')).outcome).toBe(true)

    expect((await runBuiltin('Timezone', 'Not/A_Real_Zone', 'timezone')).outcome).toContain('valid IANA timezone')
    expect((await runBuiltin('Timezone', '+08:00', 'timezone')).outcome).toContain('valid IANA timezone')
    expect((await runBuiltin('Timezone', '', 'timezone')).outcome).toContain('valid IANA timezone')
  })
})

describe('built-in CurrencyCode validator', () => {
  it('uppercases valid ISO 4217 currency codes and enforces optional allowlists', async () => {
    const ok = await runBuiltin('currency-code', ' usd ', 'currency')
    expect(ok.name).toBe('CurrencyCode')
    expect(ok.normalized).toBe('USD')
    expect(ok.outcome).toBe(true)

    expect((await runBuiltin('CurrencyCode:USD,EUR', 'eur', 'currency')).outcome).toBe(true)
    expect((await runBuiltin('CurrencyCode:USD,EUR', 'JPY', 'currency')).outcome).toContain('USD, EUR')
    expect((await runBuiltin('CurrencyCode', 'ZZZ', 'currency')).outcome).toContain('ISO 4217')
    expect((await runBuiltin('CurrencyCode', 'US', 'currency')).outcome).toContain('ISO 4217')
  })

  it('rejects invalid allowlist codes in configuration', async () => {
    await expect(runBuiltin('CurrencyCode:NOPE', 'USD')).rejects.toThrow('invalid ISO 4217')
  })
})

describe('built-in Uuid validator', () => {
  it('lowercases canonical UUIDs and supports version pinning', async () => {
    const v4 = '550E8400-E29B-41D4-A716-446655440000'
    const v7 = '018f2d97-8000-7000-8000-000000000001'

    const ok = await runBuiltin('uuid', `  ${v4}  `, 'id')
    expect(ok.name).toBe('Uuid')
    expect(ok.normalized).toBe(v4.toLowerCase())
    expect(ok.outcome).toBe(true)

    expect((await runBuiltin('Uuid:4', v4, 'id')).outcome).toBe(true)
    expect((await runBuiltin('Uuid:7', v7, 'id')).outcome).toBe(true)
    expect((await runBuiltin('Uuid:4', v7, 'id')).outcome).toContain('UUIDv4')
    expect((await runBuiltin('Uuid', 'not-a-uuid', 'id')).outcome).toContain('valid UUID')
  })

  it('rejects out-of-range version arguments', async () => {
    await expect(runBuiltin('Uuid:9', '550e8400-e29b-41d4-a716-446655440000')).rejects.toThrow('between 1 and 8')
  })
})

describe('built-in MinorUnits validator', () => {
  it('accepts safe integer minor units and rejects floats, NaN, Infinity, and out-of-range amounts', async () => {
    expect((await runBuiltin('minor-units', 0, 'amount')).outcome).toBe(true)
    expect((await runBuiltin('MinorUnits', 1999, 'amount')).outcome).toBe(true)
    expect((await runBuiltin('MinorUnits:positive', 1, 'amount')).outcome).toBe(true)
    expect((await runBuiltin('MinorUnits:positive', 0, 'amount')).outcome).toContain('at least 1')
    expect((await runBuiltin('MinorUnits:signed', -500, 'adjustment')).outcome).toBe(true)
    expect((await runBuiltin('MinorUnits:100,5000', 2500, 'amount')).outcome).toBe(true)
    expect((await runBuiltin('MinorUnits:100,5000', 50, 'amount')).outcome).toContain('at least 100')
    expect((await runBuiltin('MinorUnits:100,5000', 6000, 'amount')).outcome).toContain('at most 5000')

    expect((await runBuiltin('MinorUnits', 19.99, 'amount')).outcome).toContain('whole integer')
    expect((await runBuiltin('MinorUnits', -1, 'amount')).outcome).toContain('0 or greater')
    expect((await runBuiltin('MinorUnits', Number.NaN, 'amount')).outcome).toContain('whole integer')
    expect((await runBuiltin('MinorUnits', Number.POSITIVE_INFINITY, 'amount')).outcome).toContain('whole integer')
  })

  it('rejects malformed numeric bounds in configuration', async () => {
    await expect(runBuiltin('MinorUnits:abc', 100)).rejects.toThrow('must be an integer')
    await expect(runBuiltin('MinorUnits:500,100', 200)).rejects.toThrow('cannot exceed')
  })
})
