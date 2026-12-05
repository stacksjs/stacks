import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertCapabilityAvailable,
  clearConfigCache,
  clearShownFormFlash,
  complianceDefault,
  configArray,
  configBoolean,
  configFloat,
  configGet,
  configHas,
  configInteger,
  configSet,
  configString,
  ConfigTypeError,
  createRequestContext,
  disableFeature,
  enableFeature,
  feature,
  flashableField,
  flashableInput,
  FORM_FLASH_COOKIE,
  FORM_FLASH_MAX_BYTES,
  hasConfigCache,
  openFormFlash,
  parseCookieHeader,
  readConfigCache,
  resetFeature,
  resolveViewPatterns,
  sealFormFlash,
  serializeConfigSnapshot,
  validateConfig,
  writeConfigCache,
} from '../src/index'
import { isCiphertext } from '../src/plain-env'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-config-deep-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('@stacksjs/config deep edge cases', () => {
  test('parseCookieHeader and createRequestContext block prototype pollution and prototype lookups', () => {
    const parsed = parseCookieHeader('__proto__=polluted; constructor=evil; prototype=bad; ok=hello%20world; badPct=%E0%A4%A; malformed; =emptykey')
    expect(parsed).toEqual({ ok: 'hello world', badPct: '%E0%A4%A' })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    const flashKey = 'test-signing-key'
    const sealed = sealFormFlash({
      path: '/signup',
      errors: { email: ['Required'] },
      old: { email: 'a@b.com' },
      expires: Date.now() + 60_000,
    }, flashKey)!

    const ctx = createRequestContext(() => ({
      url: 'https://example.com/signup?__proto__=bad&constructor=evil&tab=billing',
      cookies: { [FORM_FLASH_COOKIE]: sealed, theme: 'dark' },
    }), () => flashKey)

    expect(ctx.cookie('theme')).toBe('dark')
    expect(ctx.cookie('toString')).toBeNull()
    expect(ctx.cookie('constructor')).toBeNull()
    expect(ctx.query()).toEqual({ tab: 'billing' })
    expect(ctx.error('email')).toBe('Required')
    expect(ctx.error('toString')).toBe('')
    expect(ctx.old('email')).toBe('a@b.com')
    expect(ctx.old('toString', 'fallback')).toBe('fallback')
    expect(ctx.oldValues('toString')).toEqual([])
    expect(ctx.oldValues('email')).toEqual(['a@b.com'])
  })

  test('form-flash blocks secret fields, non-finite numbers, prototype keys, NaN clocks, and enforces cookie size ceiling', () => {
    expect(flashableField('password')).toBe(false)
    expect(flashableField('current_password')).toBe(false)
    expect(flashableField('apiKey')).toBe(false)
    expect(flashableField('cardNumber')).toBe(false)
    expect(flashableField('__proto__')).toBe(false)
    expect(flashableField('constructor')).toBe(false)
    expect(flashableField('prototype')).toBe(false)
    expect(flashableField('   ')).toBe(false)
    expect(flashableField('username')).toBe(true)

    const filtered = flashableInput({
      username: 'alice',
      age: 30,
      nanVal: Number.NaN,
      infVal: Number.POSITIVE_INFINITY,
      negInf: Number.NEGATIVE_INFINITY,
      active: true,
      tags: ['a', 'b'],
      badArray: ['a', Number.NaN],
      password: 'secret',
      __proto__: 'polluted',
    })
    expect(filtered).toEqual({
      username: 'alice',
      age: '30',
      active: 'true',
      tags: ['a', 'b'],
    })

    const key = 'secret-app-key'
    const now = Date.now()
    const huge = sealFormFlash({
      path: '/form/',
      errors: { title: ['Invalid'] },
      old: {
        short: 'ok',
        essay: 'x'.repeat(5000),
      },
      expires: now + 60_000,
    }, key)!

    expect(huge.length).toBeLessThanOrEqual(FORM_FLASH_MAX_BYTES)
    // Matches same path regardless of trailing slash
    const opened = openFormFlash(huge, key, '/form', now)
    expect(opened).not.toBeNull()
    expect(opened?.old.short).toBe('ok')
    expect(opened?.old.essay).toBeUndefined()

    // Rejects NaN clock, expired clock, wrong page, wrong key, tampered signature
    expect(openFormFlash(huge, key, '/form', Number.NaN)).toBeNull()
    expect(openFormFlash(huge, key, '/form', now + 60_000)).toBeNull()
    expect(openFormFlash(huge, key, '/other', now)).toBeNull()
    expect(openFormFlash(huge, 'wrong-key', '/form', now)).toBeNull()
    expect(openFormFlash(`${huge}x`, key, '/form', now)).toBeNull()
    expect(sealFormFlash({ path: '/', errors: {}, old: {}, expires: now + 1000 }, '')).toBeNull()

    // clearShownFormFlash only clears on GET/HEAD HTML responses for the matching page
    const getReq = new Request('https://example.com/form', {
      method: 'GET',
      headers: { cookie: `${FORM_FLASH_COOKIE}=${huge}` },
    })
    const htmlRes = new Response('<html/>', { headers: { 'content-type': 'text/html' } })
    const cleared = clearShownFormFlash(getReq, htmlRes, key)
    expect(cleared.headers.get('set-cookie')).toContain('Max-Age=0')

    const jsonRes = new Response('{}', { headers: { 'content-type': 'application/json' } })
    const untouched = clearShownFormFlash(getReq, jsonRes, key)
    expect(untouched.headers.get('set-cookie')).toBeNull()
  })

  test('typed getters enforce strict types, reject NaN/Infinity/floats/prototype paths, and support lazy defaults', () => {
    expect(configHas('')).toBe(false)
    expect(configHas('app..name')).toBe(false)
    expect(configHas('__proto__.polluted')).toBe(false)
    expect(configHas('constructor.prototype')).toBe(false)
    expect(configGet('__proto__.polluted', 'safe')).toBe('safe')

    expect(() => configSet('', 'x')).toThrow('non-empty string')
    expect(() => configSet('app..name', 'x')).toThrow('empty segment')
    expect(() => configSet('app.__proto__.evil', 'x')).toThrow('Forbidden')
    expect(() => configSet('constructor.evil', 'x')).toThrow('Forbidden')

    expect(configString('nonexistent.key.xyz', () => 'lazy')).toBe('lazy')
    expect(configInteger('nonexistent.key.xyz', 42)).toBe(42)
    expect(configFloat('nonexistent.key.xyz', 3.14)).toBe(3.14)
    expect(configBoolean('nonexistent.key.xyz', false)).toBe(false)
    expect(configArray('nonexistent.key.xyz', [1, 2])).toEqual([1, 2])

    expect(() => configInteger('nonexistent.key.xyz', 3.14)).toThrow(ConfigTypeError)
    expect(() => configInteger('nonexistent.key.xyz', Number.NaN)).toThrow(ConfigTypeError)
    expect(() => configFloat('nonexistent.key.xyz', Number.POSITIVE_INFINITY)).toThrow(ConfigTypeError)
    expect(() => configString('nonexistent.key.xyz')).toThrow(ConfigTypeError)
    expect(() => configBoolean('nonexistent.key.xyz')).toThrow(ConfigTypeError)
    expect(() => configArray('nonexistent.key.xyz')).toThrow(ConfigTypeError)
  })

  test('feature() returns false for prototype property names and honors runtime enable/disable/reset', () => {
    expect(feature('toString' as any)).toBe(false)
    expect(feature('constructor' as any)).toBe(false)
    expect(feature('valueOf' as any)).toBe(false)

    enableFeature('commerce')
    expect(feature('commerce')).toBe(true)
    disableFeature('commerce')
    expect(feature('commerce')).toBe(false)
    resetFeature('commerce')
  })

  test('resolveViewPatterns blocks path traversal, leading slashes, and null bytes', () => {
    const res = resolveViewPatterns(
      '/app/views',
      '/defaults/views',
      ['../escape', 'sub/../../escape', 'errors\0/../secret', '/errors', 'missing-dir', ''],
      p => p === '/defaults/views/errors',
      [],
    )
    expect(res.patterns).toEqual(['/app/views', '/defaults/views/errors'])
    expect(res.missing).toEqual(['missing-dir'])
  })

  test('serializeConfigSnapshot and config-cache handle circular refs, Date/RegExp/Map/Set/BigInt/NaN, and corrupt cache files', () => {
    const circular: Record<string, unknown> = {
      str: 'ok',
      num: 7,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      big: 9007199254740993n,
      validDate: new Date('2026-06-01T00:00:00.000Z'),
      invalidDate: new Date('not-a-date'),
      regex: /abc/gi,
      set: new Set(['a', 'b']),
      map: new Map<string, unknown>([['k', 'v'], ['__proto__', 'bad']]),
      fn: () => 1,
      sym: Symbol('x'),
      undef: undefined,
    }
    circular.self = circular

    const snap = serializeConfigSnapshot(circular)
    expect(snap.str).toBe('ok')
    expect(snap.num).toBe(7)
    expect(snap.nan).toBeNull()
    expect(snap.inf).toBeNull()
    expect(snap.big).toBe('9007199254740993')
    expect(snap.validDate).toBe('2026-06-01T00:00:00.000Z')
    expect(snap.invalidDate).toBeNull()
    expect(snap.regex).toBe('/abc/gi')
    expect(snap.set).toEqual(['a', 'b'])
    expect(snap.map).toEqual({ k: 'v' })
    expect('fn' in snap).toBe(false)
    expect('sym' in snap).toBe(false)
    expect('undef' in snap).toBe(false)
    expect('self' in snap).toBe(false)

    const dir = makeTempDir()
    const cacheFile = join(dir, 'cache/config.json')
    expect(hasConfigCache(cacheFile)).toBe(false)
    expect(readConfigCache(cacheFile)).toBeNull()
    expect(clearConfigCache(cacheFile)).toBe(false)

    const written = writeConfigCache({ app: { name: 'Stacks' } }, cacheFile)
    expect(written.sections).toBe(1)
    expect(hasConfigCache(cacheFile)).toBe(true)
    expect(readConfigCache(cacheFile)).toEqual({ app: { name: 'Stacks' } })
    expect(clearConfigCache(cacheFile)).toBe(true)
    expect(hasConfigCache(cacheFile)).toBe(false)

    // Corrupt / non-object / prototype-polluting cache files
    writeFileSync(cacheFile, '{broken')
    expect(readConfigCache(cacheFile)).toBeNull()
    writeFileSync(cacheFile, '[1,2,3]')
    expect(readConfigCache(cacheFile)).toBeNull()
    writeFileSync(cacheFile, '{"__proto__":{"polluted":true},"ok":1}')
    expect(readConfigCache(cacheFile)).toEqual({ ok: 1 })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  test('validateConfig detects ciphertext leaks, out-of-range ports, unsupported drivers, and bad section shapes', () => {
    expect(isCiphertext('encrypted:v2:abc')).toBe(true)
    expect(isCiphertext('enc:abc')).toBe(true)
    expect(isCiphertext('plain')).toBe(false)

    const issues = validateConfig({
      app: { env: 'encrypted:v2:ciphertext' as any, debug: 'yes' as any },
      ports: { frontend: 0, api: 70000, admin: 'not-a-port' as any } as any,
      database: { default: 'dynamodb' as any } as any,
      queue: { default: 'nonexistent-driver' as any } as any,
      compliance: { profile: 'iso27001' as any } as any,
      logging: 'not-an-object' as any,
    })

    expect(issues.some(i => i.path === 'app.env' && i.message.includes('still encrypted'))).toBe(true)
    expect(issues.some(i => i.path === 'app.debug')).toBe(true)
    expect(issues.some(i => i.path === 'ports.frontend')).toBe(true)
    expect(issues.some(i => i.path === 'ports.api')).toBe(true)
    expect(issues.some(i => i.path === 'ports.admin')).toBe(true)
    expect(issues.some(i => i.path === 'database.default' && i.message.includes('unsupported'))).toBe(true)
    expect(issues.some(i => i.path === 'queue.default' && i.message.includes('unknown'))).toBe(true)
    expect(issues.some(i => i.path === 'compliance.profile')).toBe(true)
    expect(issues.some(i => i.path === 'logging')).toBe(true)
  })

  test('complianceDefault and assertCapabilityAvailable honor explicit falsy values and aliases', () => {
    expect(complianceDefault('encryptedBackups', false, false, 'hipaa')).toBe(false)
    expect(complianceDefault('auditRetentionDays', 0, 30, 'soc2')).toBe(0)
    expect(complianceDefault('auditRetentionDays', undefined, 30, 'soc2')).toBe(366)
    expect(complianceDefault('auditRetentionDays', undefined, 30, 'hipaa')).toBe(2192)
    expect(complianceDefault('auditRetentionDays', undefined, 30, false)).toBe(30)

    expect(assertCapabilityAvailable('database', 'libsql').name).toBe('turso')
    expect(() => assertCapabilityAvailable('database', 'dynamodb')).toThrow('unsupported')
    expect(() => assertCapabilityAvailable('cache', 'unknown-cache')).toThrow('Unknown cache driver')
  })
})
