import { afterEach, describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { Waf } from '../src'
import { ABI_VERSION, AuditFormat, bytes, CONFIG_SIZE, INTERVENTION_SIZE, Mode, Phase, Status, statusName } from '../src/ffi'
import { findWafLibrary, libraryFileName } from '../src/library'
import { DEFAULT_ALLOWED_METHODS, renderWafRules } from '../src/rules'

const prevWafLib = process.env.ZIG_WAF_LIBRARY

afterEach(() => {
  if (prevWafLib === undefined) delete process.env.ZIG_WAF_LIBRARY
  else process.env.ZIG_WAF_LIBRARY = prevWafLib
})

describe('WAF SecLang rule rendering & injection defense edge cases', () => {
  const mockRead = (p: string) => `# loaded ${p}\nSecRule ARGS "@rx test" "id:900001,phase:1,pass"`

  it('refuses missing or empty rule lists and propagates file read failures', () => {
    expect(() => renderWafRules({})).toThrow(/names no rule files/)
    expect(() => renderWafRules({ rules: [] })).toThrow(/names no rule files/)
    expect(() => renderWafRules({ rules: ['/missing/crs.conf'] }, () => {
      throw new Error('ENOENT: no such file')
    })).toThrow('ENOENT: no such file')
  })

  it('emits default thresholds, paranoia level, and Stacks HTTP methods before user rule files', () => {
    const res = renderWafRules({ rules: ['/crs/crs-setup.conf', '/crs/rules/REQUEST-901.conf'] }, mockRead)

    expect(res.warnings).toEqual([])
    expect(res.dataDir).toBe('/crs/rules')
    expect(res.text).toContain('SecRuleEngine On\nSecRequestBodyAccess On\n')
    expect(res.text).toContain('setvar:tx.blocking_paranoia_level=1,setvar:tx.paranoia_level=1')
    expect(res.text).toContain('setvar:tx.inbound_anomaly_score_threshold=5,setvar:tx.outbound_anomaly_score_threshold=4')
    expect(res.text).toContain(`setvar:'tx.allowed_methods=${DEFAULT_ALLOWED_METHODS.join(' ')}'`)
    expect(res.text.endsWith('\n')).toBe(true)

    // Setup rules precede all loaded files, and file order is preserved
    const setupIdx = res.text.indexOf('tx.allowed_methods')
    const file1Idx = res.text.indexOf('# /crs/crs-setup.conf')
    const file2Idx = res.text.indexOf('# /crs/rules/REQUEST-901.conf')
    expect(setupIdx).toBeLessThan(file1Idx)
    expect(file1Idx).toBeLessThan(file2Idx)
  })

  it('assigns unique sequential IDs to multiple bypass paths and path-scoped exclusions while ordering unscoped removals after rules', () => {
    const res = renderWafRules({
      rules: ['/rules/main.conf'],
      dataDir: '/custom/data',
      paranoiaLevel: 3,
      inboundThreshold: 7,
      outboundThreshold: 6,
      bypassPaths: ['/health', '/metrics', '/webhooks/stripe'],
      exclusions: [
        { ruleId: 941100, pathPattern: '^/editor/', reason: 'rich text' },
        { ruleId: 941160, pathPattern: '^/markdown/', reason: 'code snippets' },
        { ruleId: 942100, reason: 'global search exclusion' },
        { ruleId: 942200, reason: 'second global exclusion' },
      ],
    }, mockRead)

    expect(res.dataDir).toBe('/custom/data')
    expect(res.warnings).toEqual([])
    expect(res.text).toContain('blocking_paranoia_level=3,setvar:tx.paranoia_level=3')
    expect(res.text).toContain('inbound_anomaly_score_threshold=7,setvar:tx.outbound_anomaly_score_threshold=6')

    // Sequential unique bypass IDs
    expect(res.text).toContain('@rx ^/health(?:/|$)" "id:100000,phase:1,pass,nolog,t:urlDecodeUni,t:normalizePath,ctl:ruleEngine=Off"')
    expect(res.text).toContain('@rx ^/metrics(?:/|$)" "id:100001,phase:1,pass,nolog,t:urlDecodeUni,t:normalizePath,ctl:ruleEngine=Off"')
    expect(res.text).toContain('@rx ^/webhooks/stripe(?:/|$)" "id:100002,phase:1,pass,nolog,t:urlDecodeUni,t:normalizePath,ctl:ruleEngine=Off"')

    // Path-scoped exclusions precede rules with unique sequential IDs; unscoped follow rules
    const rulesIdx = res.text.indexOf('# /rules/main.conf')
    const scoped1 = res.text.indexOf('id:101000,phase:1,pass,nolog,t:urlDecodeUni,t:normalizePath,ctl:ruleRemoveById=941100')
    const scoped2 = res.text.indexOf('id:101001,phase:1,pass,nolog,t:urlDecodeUni,t:normalizePath,ctl:ruleRemoveById=941160')
    const unscoped1 = res.text.indexOf('SecRuleRemoveById 942100')
    const unscoped2 = res.text.indexOf('SecRuleRemoveById 942200')

    expect(scoped1).toBeGreaterThan(-1)
    expect(scoped2).toBeGreaterThan(scoped1)
    expect(scoped2).toBeLessThan(rulesIdx)
    expect(unscoped1).toBeGreaterThan(rulesIdx)
    expect(unscoped2).toBeGreaterThan(unscoped1)
  })

  it('escapes quotes, backslashes, CR/LF in bypassPaths & pathPatterns and drops invalid ruleIds & HTTP methods with warnings', () => {
    const res = renderWafRules({
      rules: ['/a.conf'],
      bypassPaths: ['/a\\b"c\r\nSecRuleEngine Off'],
      exclusions: [
        { ruleId: 942100, pathPattern: '^/api/"test"\\d+\r\nSecRuleEngine Off', reason: 'escape check' },
        { ruleId: 0, reason: 'zero' },
        { ruleId: -10, reason: 'negative' },
        { ruleId: 3.14, reason: 'float' },
        { ruleId: Number.NaN, reason: 'nan' },
        { ruleId: Number.POSITIVE_INFINITY, reason: 'inf' },
      ],
      allowedMethods: ['GET', 'HEAD', 'get', 'POST ', 'PUT\'', 'DELETE\nSecRuleEngine Off', '123', ''],
    }, mockRead)

    expect(res.text).toContain('@rx ^/a\\\\\\\\b\\"c  SecRuleEngine Off(?:/|$)"')
    expect(res.text).toContain('@rx ^/api/\\"test\\"\\\\d+  SecRuleEngine Off"')
    expect(res.text).not.toMatch(/^SecRuleEngine Off$/m)
    expect(res.text).toContain("setvar:'tx.allowed_methods=GET HEAD'")
    // 5 invalid ruleIds + 6 invalid HTTP methods = 11 warnings
    expect(res.warnings).toHaveLength(11)
    expect(res.warnings.filter(w => w.includes('Exclusion for rule')).length).toBe(5)
    expect(res.warnings.filter(w => w.includes('Allowed method')).length).toBe(6)
  })

  it('supports empty allowedMethods list cleanly without throwing', () => {
    const res = renderWafRules({ rules: ['/a.conf'], allowedMethods: [] }, mockRead)
    expect(res.text).toContain("setvar:'tx.allowed_methods='")
    expect(res.warnings).toEqual([])
  })
})

describe('WAF library discovery & constructor fail-closed behavior', () => {
  it('resolves platform library filenames and enforces explicit library path discovery', () => {
    expect(libraryFileName('darwin')).toBe('libzig-waf.dylib')
    expect(libraryFileName('win32')).toBe('zig-waf.dll')
    expect(libraryFileName('linux')).toBe('libzig-waf.so')
    expect(libraryFileName('freebsd')).toBe('libzig-waf.so')

    // Missing both configured path and env var
    expect(() => findWafLibrary(undefined, {})).toThrow(/security\.waf\.library or ZIG_WAF_LIBRARY/)
    expect(() => findWafLibrary('', {})).toThrow(/security\.waf\.library or ZIG_WAF_LIBRARY/)

    // Non-existent path identifies which source provided it
    expect(() => findWafLibrary('/no/such/libzig-waf.dylib', {})).toThrow(/from security\.waf\.library/)
    expect(() => findWafLibrary(undefined, { ZIG_WAF_LIBRARY: '/no/such/libzig-waf.so' })).toThrow(/from ZIG_WAF_LIBRARY/)

    // Explicit path overrides ZIG_WAF_LIBRARY; empty string falls back to env
    expect(findWafLibrary(import.meta.path, { ZIG_WAF_LIBRARY: '/nonexistent' })).toBe(import.meta.path)
    expect(findWafLibrary('', { ZIG_WAF_LIBRARY: import.meta.path })).toBe(import.meta.path)
  })

  it('Waf constructor fails loudly when native library is missing or unset without invoking FFI', () => {
    delete process.env.ZIG_WAF_LIBRARY
    expect(() => new Waf({ rules: ['/a.conf'] })).toThrow(/security\.waf\.library or ZIG_WAF_LIBRARY/)
    expect(() => new Waf({ rules: ['/a.conf'], library: '/nonexistent/libzig-waf.dylib' })).toThrow(/is not at \/nonexistent\/libzig-waf\.dylib/)
  })
})

describe('WAF FFI constants, status names, and buffer helpers', () => {
  it('exposes accurate ABI constants, statusName lookup, and zero-copy Uint8Array bytes()', () => {
    expect(ABI_VERSION).toBe(0x00010001)
    expect(CONFIG_SIZE).toBe(120)
    expect(INTERVENTION_SIZE).toBe(56)
    expect(Mode).toEqual({ ENABLED: 0, DETECTION_ONLY: 1 })
    expect(Phase).toEqual({ REQUEST_HEADERS: 1, REQUEST_BODY: 2, LOGGING: 5 })
    expect(AuditFormat).toEqual({ JSON: 1 })

    for (const [name, code] of Object.entries(Status)) {
      expect(statusName(code)).toBe(name)
    }
    expect(statusName(999)).toBe('status 999')

    const ascii = bytes('GET')
    expect(Array.from(ascii)).toEqual([71, 69, 84])
    const utf8 = bytes('café')
    expect(utf8.byteLength).toBe(5)
    expect(bytes('').byteLength).toBe(0)
    const raw = new Uint8Array([1, 2, 3])
    expect(bytes(raw)).toBe(raw)
  })
})

const nativeLibrary = process.env.ZIG_WAF_LIBRARY
describe.skipIf(!nativeLibrary)('WAF native engine lifecycle & body-limit edge cases', () => {
  it('enforces maxBodyBytes with 413 in blocking mode and rejects inspect() after idempotent close()', () => {
    const waf = new Waf({
      library: nativeLibrary,
      rules: [join(import.meta.dir, 'fixtures/crs-sqli.conf')],
      mode: 'blocking',
      maxBodyBytes: 16,
    })

    const tooLarge = waf.inspect({
      clientAddress: '203.0.113.1',
      clientPort: 40000,
      serverAddress: '127.0.0.1',
      serverPort: 3000,
      method: 'POST',
      uri: '/upload',
      headers: [['host', 'app.test']],
      body: 'x'.repeat(32),
    })
    expect(tooLarge).toEqual({ matched: true, enforced: true, status: 413 })

    waf.close()
    waf.close() // idempotent
    expect(() => waf.inspect({
      clientAddress: '203.0.113.1',
      clientPort: 40000,
      serverAddress: '127.0.0.1',
      serverPort: 3000,
      method: 'GET',
      uri: '/',
      headers: [['host', 'app.test']],
    })).toThrow(/closed/)
  })
})
