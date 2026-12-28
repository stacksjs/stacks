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

    // Rejects embedded credentials in all modes (stacksjs/stacks#3764)
    expect((await runBuiltin('SafeUrl', 'https://user:pass@example.com/hook', 'webhook_url')).outcome).toContain('embedded credentials')
    expect((await runBuiltin('SafeUrl:https,public', 'https://user:pass@example.com/hook', 'webhook_url')).outcome).toContain('embedded credentials')
    expect((await runBuiltin('SafeUrl:https,public', 'https://user@example.com/hook', 'webhook_url')).outcome).toContain('embedded credentials')
    expect((await runBuiltin('SafeUrl:https,public', 'https://@example.com/hook', 'webhook_url')).outcome).toContain('embedded credentials')
    // `@` inside path or query must remain allowed
    expect((await runBuiltin('SafeUrl:https,public', 'https://example.com/@ada/hook?email=a@b.com', 'webhook_url')).outcome).toBe(true)
  })

  it('blocks localhost, loopback, private IPv4/IPv6, and IPv6 transition/special SSRF targets when public is set', async () => {
    expect((await runBuiltin('SafeUrl:https,public', 'https://example.com/hook', 'webhook_url')).outcome).toBe(true)
    expect((await runBuiltin('SafeUrl:https,public', 'https://[2606:2800:220:1:248:1893:25c8:1946]/hook', 'webhook_url')).outcome).toBe(true)

    const blocked = [
      'https://localhost/hook',
      'https://intranet/hook',
      'https://api.localhost/hook',
      'https://service.local/hook',
      'https://metadata.internal/hook',
      'https://box.localdomain/hook',
      'https://box.home.arpa/hook',
      'https://127.0.0.1/hook',
      'https://0x7f000001/hook',
      'https://2130706433/hook',
      'https://10.0.0.5/hook',
      'https://172.16.0.1/hook',
      'https://192.168.1.10/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://100.64.0.1/hook',
      'https://192.88.99.1/hook',
      'https://198.51.100.1/hook',
      'https://203.0.113.1/hook',
      'https://[::]/hook',
      'https://[::1]/hook',
      'https://[::127.0.0.1]/hook',
      'https://[::7f00:1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::ffff:169.254.169.254]/hook',
      'https://[::ffff:0:127.0.0.1]/hook',
      'https://[2002:7f00:1::]/hook',
      'https://[2001:0:4136:e378::1]/hook',
      'https://[2001::]/hook',
      'https://[2001:2::1]/hook',
      'https://[2001:db8::1]/hook',
      'https://[64:ff9b::127.0.0.1]/hook',
      'https://[64:ff9b:1::1]/hook',
      'https://[100::1]/hook',
      'https://[fc00::1]/hook',
      'https://[fe80::1]/hook',
      'https://[fec0::1]/hook',
      'https://[ff02::1]/hook',
    ]
    for (const candidate of blocked) {
      expect((await runBuiltin('SafeUrl:https,public', candidate, 'webhook_url')).outcome, candidate).toContain('public host')
    }
    expect((await runBuiltin('SafeUrl:https,public', 'https://[fe80::1%25eth0]/hook', 'webhook_url')).outcome).toContain('valid URL')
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

describe('built-in E164Phone validator', () => {
  it('validates canonical E.164 phone numbers and optional country calling code allowlists', async () => {
    const ok = await runBuiltin('e164-phone', '  +14155552671  ', 'phone')
    expect(ok.name).toBe('E164Phone')
    expect(ok.normalized).toBe('+14155552671')
    expect(ok.outcome).toBe(true)

    expect((await runBuiltin('E164Phone:1,44', '+442079460958', 'phone')).outcome).toBe(true)
    expect((await runBuiltin('E164Phone:+1,+44', '+61293744000', 'phone')).outcome).toContain('+1, +44')

    expect((await runBuiltin('E164Phone', '4155552671', 'phone')).outcome).toContain('E.164')
    expect((await runBuiltin('E164Phone', '+0123456789', 'phone')).outcome).toContain('E.164')
    expect((await runBuiltin('E164Phone', '+123456', 'phone')).outcome).toContain('E.164')
    expect((await runBuiltin('E164Phone', '+1234567890123456', 'phone')).outcome).toContain('E.164')
    expect((await runBuiltin('E164Phone', '+1 415-555-2671', 'phone')).outcome).toContain('E.164')
  })

  it('rejects malformed country code arguments', async () => {
    await expect(runBuiltin('E164Phone:01', '+14155552671')).rejects.toThrow('invalid country calling code')
    await expect(runBuiltin('E164Phone:US', '+14155552671')).rejects.toThrow('invalid country calling code')
  })
})

describe('built-in Domain validator', () => {
  it('lowercases RFC 1035/1123 hostnames and supports wildcard and public flags', async () => {
    const ok = await runBuiltin('domain', '  App.StacksJS.COM  ', 'domain')
    expect(ok.name).toBe('Domain')
    expect(ok.normalized).toBe('app.stacksjs.com')
    expect(ok.outcome).toBe(true)

    expect((await runBuiltin('Domain', 'xn--bcher-kva.example', 'domain')).outcome).toBe(true)
    expect((await runBuiltin('Domain:wildcard', '*.example.com', 'domain')).outcome).toBe(true)
    expect((await runBuiltin('Domain:wildcard', '*.com', 'domain')).outcome).toContain('valid domain name')
    expect((await runBuiltin('Domain', '*.example.com', 'domain')).outcome).toContain('valid domain name')

    expect((await runBuiltin('Domain:public', 'api.example.com', 'domain')).outcome).toBe(true)
    for (const privateHost of ['api.localhost', 'printer.local', 'db.internal', 'router.lan', 'box.home.arpa', 'test.invalid']) {
      expect((await runBuiltin('Domain:public', privateHost, 'domain')).outcome, privateHost).toContain('public domain')
    }

    for (const invalid of ['localhost', '127.0.0.1', 'https://example.com', 'example.com/path', '-bad.example.com', 'bad-.example.com', 'a..b.com', 'example.123', 'example.com.']) {
      expect((await runBuiltin('Domain', invalid, 'domain')).outcome, invalid).toContain('valid domain name')
    }
  })

  it('rejects unknown Domain options', async () => {
    await expect(runBuiltin('Domain:apex', 'example.com')).rejects.toThrow('unknown option')
  })
})

describe('built-in IpAddress validator', () => {
  it('validates strict IPv4 and IPv6 addresses with family and public filters', async () => {
    const v4 = await runBuiltin('ip-address', '  93.184.216.34  ', 'ip')
    expect(v4.name).toBe('IpAddress')
    expect(v4.normalized).toBe('93.184.216.34')
    expect(v4.outcome).toBe(true)

    const v6 = await runBuiltin('IpAddress:v6', '  2001:4860:4860::8888  ', 'ip')
    expect(v6.normalized).toBe('2001:4860:4860::8888')
    expect(v6.outcome).toBe(true)

    expect((await runBuiltin('IpAddress:v4', '2001:4860:4860::8888', 'ip')).outcome).toContain('IPv4')
    expect((await runBuiltin('IpAddress:v6', '93.184.216.34', 'ip')).outcome).toContain('IPv6')

    // Rejects leading-zero octal-ambiguous IPv4, out-of-range octets, and IPv6 zone IDs
    expect((await runBuiltin('IpAddress:v4', '010.0.0.1', 'ip')).outcome).toContain('IPv4')
    expect((await runBuiltin('IpAddress:v4', '256.0.0.1', 'ip')).outcome).toContain('IPv4')
    expect((await runBuiltin('IpAddress:v6', 'fe80::1%eth0', 'ip')).outcome).toContain('IPv6')

    expect((await runBuiltin('IpAddress:public', '93.184.216.34', 'ip')).outcome).toBe(true)
    expect((await runBuiltin('IpAddress:public', '2001:4860:4860::8888', 'ip')).outcome).toBe(true)

    const nonPublic = [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '::',
      '::1',
      '0:0:0:0:0:0:0:1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'fec0::1',
      'ff02::1',
      '::127.0.0.1',
      '::7f00:1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.5',
      '::ffff:0:127.0.0.1',
      '2002:7f00:1::',
      '2001:0:4136:e378::1',
      '2001:db8::1',
      '64:ff9b::127.0.0.1',
      '64:ff9b:1::1',
      '100::1',
      '192.88.99.1',
      '198.51.100.1',
      '203.0.113.1',
    ]
    for (const candidate of nonPublic) {
      expect((await runBuiltin('IpAddress:public', candidate, 'ip')).outcome, candidate).toContain('public IP')
    }
  })

  it('rejects contradictory or unknown IpAddress options', async () => {
    await expect(runBuiltin('IpAddress:v4,v6', '93.184.216.34')).rejects.toThrow('both v4 and v6')
    await expect(runBuiltin('IpAddress:v5', '93.184.216.34')).rejects.toThrow('unknown option')
  })
})

describe('built-in IsoDate validator', () => {
  it('validates real Gregorian calendar dates, leap years, relative modes, and date ranges', async () => {
    const ok = await runBuiltin('iso-date', '  2024-02-29  ', 'date')
    expect(ok.name).toBe('IsoDate')
    expect(ok.normalized).toBe('2024-02-29')
    expect(ok.outcome).toBe(true)

    expect((await runBuiltin('IsoDate', '2025-02-29', 'date')).outcome).toContain('YYYY-MM-DD')
    expect((await runBuiltin('IsoDate', '2026-04-31', 'date')).outcome).toContain('YYYY-MM-DD')
    expect((await runBuiltin('IsoDate', '2026-13-01', 'date')).outcome).toContain('YYYY-MM-DD')
    expect((await runBuiltin('IsoDate', '2026-04-15T12:00:00Z', 'date')).outcome).toContain('YYYY-MM-DD')

    expect((await runBuiltin('IsoDate:past', '2000-01-01', 'date')).outcome).toBe(true)
    expect((await runBuiltin('IsoDate:past', '2999-01-01', 'date')).outcome).toContain('before today')
    expect((await runBuiltin('IsoDate:future', '2999-01-01', 'date')).outcome).toBe(true)
    expect((await runBuiltin('IsoDate:future', '2000-01-01', 'date')).outcome).toContain('after today')
    expect((await runBuiltin('IsoDate:not-past', '2999-01-01', 'date')).outcome).toBe(true)
    expect((await runBuiltin('IsoDate:not-past', '2000-01-01', 'date')).outcome).toContain('today or a future')
    expect((await runBuiltin('IsoDate:not-future', '2000-01-01', 'date')).outcome).toBe(true)
    expect((await runBuiltin('IsoDate:not-future', '2999-01-01', 'date')).outcome).toContain('today or a past')

    expect((await runBuiltin('IsoDate:2020-01-01,2030-12-31', '2026-06-15', 'date')).outcome).toBe(true)
    expect((await runBuiltin('IsoDate:2020-01-01,2030-12-31', '2019-12-31', 'date')).outcome).toContain('on or after 2020-01-01')
    expect((await runBuiltin('IsoDate:2020-01-01,2030-12-31', '2031-01-01', 'date')).outcome).toContain('on or before 2030-12-31')
  })

  it('rejects malformed IsoDate bounds or invalid option combinations', async () => {
    await expect(runBuiltin('IsoDate:bad-mode', '2026-04-15')).rejects.toThrow('invalid minimum date')
    await expect(runBuiltin('IsoDate:2030-01-01,2020-01-01', '2026-04-15')).rejects.toThrow('cannot be after')
    await expect(runBuiltin('IsoDate:past,2030-01-01', '2000-01-01')).rejects.toThrow('second argument')
  })
})

describe('built-in HexColor validator', () => {
  it('lowercases CSS hex colors and enforces long and alpha flags', async () => {
    const ok = await runBuiltin('hex-color', '  #3B82F6  ', 'color')
    expect(ok.name).toBe('HexColor')
    expect(ok.normalized).toBe('#3b82f6')
    expect(ok.outcome).toBe(true)

    expect((await runBuiltin('HexColor', '#fff', 'color')).outcome).toBe(true)
    expect((await runBuiltin('HexColor:6', '#fff', 'color')).outcome).toContain('6-digit hex color')
    expect((await runBuiltin('HexColor:long', '#00ffaa', 'color')).outcome).toBe(true)
    expect((await runBuiltin('HexColor', '#3b82f680', 'color')).outcome).toContain('valid hex color')
    expect((await runBuiltin('HexColor:alpha', '#3b82f680', 'color')).outcome).toBe(true)
    expect((await runBuiltin('HexColor:alpha', '#0f8c', 'color')).outcome).toBe(true)
    expect((await runBuiltin('HexColor:long,alpha', '#0f8c', 'color')).outcome).toContain('valid hex color')
    expect((await runBuiltin('HexColor:long,alpha', '#3b82f680', 'color')).outcome).toBe(true)

    expect((await runBuiltin('HexColor', '3b82f6', 'color')).outcome).toContain('valid hex color')
    expect((await runBuiltin('HexColor', '#gggggg', 'color')).outcome).toContain('valid hex color')
  })

  it('rejects unknown HexColor options', async () => {
    await expect(runBuiltin('HexColor:rgb', '#3b82f6')).rejects.toThrow('unknown option')
  })
})

describe('built-in Handle validator', () => {
  it('normalizes and validates URL-safe username handles with length bounds', async () => {
    const ok = await runBuiltin('handle', '  Ada_Lovelace-1  ', 'handle')
    expect(ok.name).toBe('Handle')
    expect(ok.normalized).toBe('ada_lovelace-1')
    expect(ok.outcome).toBe(true)

    expect((await runBuiltin('Handle', 'ab', 'handle')).outcome).toContain('at least 3')
    expect((await runBuiltin('Handle:2,10', 'ab', 'handle')).outcome).toBe(true)
    expect((await runBuiltin('Handle:2,10', 'elevenchars', 'handle')).outcome).toContain('at most 10')

    for (const bad of ['_leading', 'trailing_', '-leading', 'double__under', 'double--dash', 'mixed_-sep', '@alice', 'has space', 'alice.smith']) {
      expect((await runBuiltin('Handle', bad, 'handle')).outcome, bad).toContain('lowercase letters')
    }
  })

  it('rejects malformed Handle length configuration', async () => {
    await expect(runBuiltin('Handle:abc', 'alice')).rejects.toThrow('positive integer')
    await expect(runBuiltin('Handle:10,5', 'alice')).rejects.toThrow('cannot exceed')
  })
})
