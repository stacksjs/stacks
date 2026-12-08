import type { ZigWafLibrary } from '../src/ffi'
import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { escapeSecLang, findWafLibrary, libraryFileName, normalizeBypassPath, renderWafRules, Waf } from '../src'
import { Status } from '../src/ffi'

const read = (path: string) => `# rules from ${path}\nSecRule ARGS "@rx x" "id:1,phase:1,pass"`

describe('renderWafRules', () => {
  test('refuses to run with no rule files, since zig-waf ships none', () => {
    expect(() => renderWafRules({})).toThrow(/names no rule files/)
  })

  test('sets the CRS paranoia level and thresholds before the rules', () => {
    const { text } = renderWafRules({ rules: ['/crs/rules/a.conf'], paranoiaLevel: 2, inboundThreshold: 10 }, read)
    expect(text).toContain('setvar:tx.blocking_paranoia_level=2')
    expect(text).toContain('setvar:tx.inbound_anomaly_score_threshold=10')
    expect(text.indexOf('blocking_paranoia_level')).toBeLessThan(text.indexOf('# rules from /crs/rules/a.conf'))
  })

  test('data files resolve next to the rule files, not crs-setup.conf one level up', () => {
    expect(renderWafRules({ rules: ['/crs/crs-setup.conf', '/crs/rules/b.conf'] }, read).dataDir).toBe('/crs/rules')
  })

  test('an explicit dataDir wins', () => {
    expect(renderWafRules({ rules: ['/crs/crs-setup.conf', '/crs/rules/b.conf'], dataDir: '/data' }, read).dataDir).toBe('/data')
  })

  test('allows the methods a Stacks API uses, ahead of the rules', () => {
    const { text } = renderWafRules({ rules: ['/crs/rules/a.conf'] }, read)
    expect(text).toContain("setvar:'tx.allowed_methods=GET HEAD POST OPTIONS PUT PATCH DELETE'")
    expect(text.indexOf('tx.allowed_methods')).toBeLessThan(text.indexOf('# rules from'))
  })

  test('allowed methods can be narrowed, and a malformed one is dropped', () => {
    const { text, warnings } = renderWafRules({ rules: ['/a.conf'], allowedMethods: ['GET', 'POST', "PUT'"] }, read)
    expect(text).toContain("setvar:'tx.allowed_methods=GET POST'")
    expect(warnings).toEqual(['Allowed method "PUT\'" was dropped: a method is upper-case letters only.'])
  })

  test('an unscoped exclusion follows the rules it removes; a path-scoped one precedes them', () => {
    const { text } = renderWafRules({
      rules: ['/crs/rules/a.conf'],
      exclusions: [{ ruleId: 942100, reason: 'search box' }, { ruleId: 941100, pathPattern: '^/editor', reason: 'rich text' }],
    }, read)
    const rules = text.indexOf('# rules from')
    expect(text.indexOf('SecRuleRemoveById 942100')).toBeGreaterThan(rules)
    expect(text.indexOf('ctl:ruleRemoveById=941100')).toBeLessThan(rules)
  })

  test('drops an exclusion without a usable rule id, and says so', () => {
    const { text, warnings } = renderWafRules({ rules: ['/a.conf'], exclusions: [{ ruleId: 0, reason: 'x' }] }, read)
    expect(text).not.toContain('SecRuleRemoveById 0')
    expect(warnings).toEqual(['Exclusion for rule "0" was dropped: the id is not a positive integer.'])
  })

  test('a quote or newline in a configured path cannot end its argument early', () => {
    const { text } = renderWafRules({ rules: ['/a.conf'], bypassPaths: ['/x" "id:5,phase:1,deny\nSecRule'] }, read)
    expect(text).toContain('@rx ^/x\\" \\"id:5,phase:1,deny SecRule(?:/|$)"')
  })

  test('escapes single quotes and ModSecurity macro expansions %{...} to prevent SecLang injection', () => {
    expect(escapeSecLang(`'%{TX.0}' "%{ENV.SECRET}"`)).toBe(`\\'\%{TX.0}\\' \\"\\%{ENV.SECRET}\\"`.replace('\%', '\\%'))
    const { text } = renderWafRules({
      rules: ['/a.conf'],
      bypassPaths: [`/cb/'%{TX.0}`],
      exclusions: [{ ruleId: 941100, pathPattern: `^/api/'%{ARGS.x}'` }],
    }, read)
    expect(text).toContain(`@rx ^/cb/\\'%\\\\{TX\\\\.0\\\\}(?:/|$)"`)
    expect(text).toContain(`@rx ^/api/\\'\\%{ARGS.x}\\'"`)
  })

  test('validates paranoiaLevel (1-4) and anomaly thresholds (positive integers)', () => {
    for (const bad of [0, 5, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, '1,ctl:ruleEngine=Off' as unknown as number]) {
      expect(() => renderWafRules({ rules: ['/a.conf'], paranoiaLevel: bad }, read)).toThrow(/paranoiaLevel/)
    }
    for (const bad of [0, -2, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '5,deny' as unknown as number]) {
      expect(() => renderWafRules({ rules: ['/a.conf'], inboundThreshold: bad }, read)).toThrow(/inboundThreshold/)
      expect(() => renderWafRules({ rules: ['/a.conf'], outboundThreshold: bad }, read)).toThrow(/outboundThreshold/)
    }
    for (const level of [1, 2, 3, 4]) {
      expect(renderWafRules({ rules: ['/a.conf'], paranoiaLevel: level }, read).text).toContain(`tx.paranoia_level=${level}`)
    }
  })

  test('normalizes bypassPaths (.., //, ?query, #hash) and allocates deterministic collision-free rule IDs', () => {
    expect(normalizeBypassPath('/api//v1/../health?probe=1#top')).toBe('/api/health')
    expect(normalizeBypassPath('metrics///')).toBe('/metrics')
    expect(normalizeBypassPath('/../../..')).toBe('/')
    expect(normalizeBypassPath('   ')).toBeNull()

    const customRead = () => 'SecRule ARGS "@rx bad" "id:100000,phase:1,deny"\nSecRule ARGS "@rx bad2" "id:101000,phase:1,deny"'
    const first = renderWafRules({
      rules: ['/custom.conf'],
      bypassPaths: ['/api//v1/../health?x=1', '/api/health#frag', '   ', '/status/./ok'],
      exclusions: [{ ruleId: 941100, pathPattern: '^/editor' }],
    }, customRead)
    const second = renderWafRules({
      rules: ['/custom.conf'],
      bypassPaths: ['/api//v1/../health?x=1', '/api/health#frag', '   ', '/status/./ok'],
      exclusions: [{ ruleId: 941100, pathPattern: '^/editor' }],
    }, customRead)

    // Deterministic output
    expect(first.text).toBe(second.text)
    // Deduplicated & canonicalized
    expect(first.text).toContain('@rx ^/api/health(?:/|$)"')
    expect(first.text).toContain('@rx ^/status/ok(?:/|$)"')
    expect(first.text.match(/@rx \^\/api\/health\(\?:\/\|\$\)"/g)).toHaveLength(1)
    expect(first.warnings.some(w => w.includes('empty after normalization'))).toBe(true)

    // Skipped colliding user rule IDs 100000 and 101000
    const allIds = [...first.text.matchAll(/\bid:(\d+)/g)].map(m => Number(m[1]))
    expect(new Set(allIds).size).toBe(allIds.length)

    // Even with >1000 bypass paths, bypass IDs never collide with exclusion IDs
    const manyBypass = Array.from({ length: 1005 }, (_, i) => `/bypass-${i}`)
    const many = renderWafRules({
      rules: ['/a.conf'],
      bypassPaths: manyBypass,
      exclusions: [{ ruleId: 941100, pathPattern: '^/editor' }],
    }, read)
    const manyIds = [...many.text.matchAll(/\bid:(\d+)/g)].map(m => Number(m[1]))
    expect(new Set(manyIds).size).toBe(manyIds.length)
  })
})

describe('Waf detection mode body truncation handling', () => {
  function fakeWafLib(): { lib: ZigWafLibrary, writtenBodyLengths: number[] } {
    const writtenBodyLengths: number[] = []
    const lib: ZigWafLibrary = {
      zig_waf_create_with_rules_at: (configPtr, rulesPtr, rulesLen, dataDirPtr, dataDirLen, outPtr) => {
        void configPtr
        void rulesPtr
        void rulesLen
        void dataDirPtr
        void dataDirLen
        void outPtr
        // Pretend handle is written via the non-zero check in Waf constructor?
        // In Bun FFI ptr() points into a BigUint64Array, so let's not dereference raw pointer here —
        // handle is checked in Waf, so we stub create cleanly below using a proxy if needed.
        return Status.OK
      },
      zig_waf_destroy: () => Status.OK,
      zig_waf_transaction_create: () => Status.OK,
      zig_waf_transaction_destroy: () => {},
      zig_waf_transaction_process_connection: () => Status.OK,
      zig_waf_transaction_process_uri: () => Status.OK,
      zig_waf_transaction_add_request_header: () => Status.OK,
      zig_waf_transaction_process_request_headers: () => Status.OK,
      zig_waf_transaction_write_request_body: (tx, bodyPtr, len) => {
        void tx
        void bodyPtr
        writtenBodyLengths.push(len)
        return Status.OK
      },
      zig_waf_transaction_process_request_body: () => Status.OK,
      zig_waf_transaction_evaluate_phase: () => Status.OK,
      zig_waf_transaction_intervention: () => Status.NOT_FOUND,
    }
    return { lib, writtenBodyLengths }
  }

  test('explicitly flags and logs body truncation in detection mode instead of silently passing as fully inspected', () => {
    const { lib, writtenBodyLengths } = fakeWafLib()
    const truncatedEvents: Array<{ method: string, uri: string, originalBodyBytes: number, inspectedBodyBytes: number }> = []
    const waf = new Waf({
      mode: 'detection',
      maxBodyBytes: 16,
      rules: ['/a.conf'],
      libraryImpl: lib,
      readRuleFile: read,
      onBodyTruncated: event => truncatedEvents.push(event),
    })
    // Set synthetic non-zero handle since fake lib didn't write into native pointer memory
    ;(waf as unknown as { handle: bigint }).handle = 1n

    const decision = waf.inspect({
      clientAddress: '127.0.0.1',
      clientPort: 50000,
      serverAddress: '127.0.0.1',
      serverPort: 3000,
      method: 'POST',
      uri: '/submit',
      headers: [['content-type', 'text/plain']],
      body: 'A'.repeat(40),
    })

    expect(writtenBodyLengths).toEqual([16])
    expect(decision).toEqual({
      matched: false,
      enforced: false,
      bodyTruncated: true,
      originalBodyBytes: 40,
      inspectedBodyBytes: 16,
    })
    expect(truncatedEvents).toEqual([{
      method: 'POST',
      uri: '/submit',
      originalBodyBytes: 40,
      inspectedBodyBytes: 16,
    }])

    // Small body within limit is NOT flagged as truncated
    const small = waf.inspect({
      clientAddress: '127.0.0.1',
      clientPort: 50001,
      serverAddress: '127.0.0.1',
      serverPort: 3000,
      method: 'POST',
      uri: '/submit',
      headers: [],
      body: 'ok',
    })
    expect(small).toEqual({ matched: false, enforced: false })
    expect(truncatedEvents).toHaveLength(1)
    waf.close()
  })
})

describe('findWafLibrary', () => {
  test('says where to get the library when none is named', () => {
    expect(() => findWafLibrary(undefined, {})).toThrow(/security\.waf\.library or ZIG_WAF_LIBRARY/)
  })

  test('names the setting a missing path came from', () => {
    expect(() => findWafLibrary(undefined, { ZIG_WAF_LIBRARY: '/nowhere/libzig-waf.so' })).toThrow(/from ZIG_WAF_LIBRARY/)
    expect(() => findWafLibrary('/nowhere/libzig-waf.so', {})).toThrow(/from security\.waf\.library/)
  })

  test('the configured path wins over the environment', () => {
    expect(findWafLibrary(import.meta.path, { ZIG_WAF_LIBRARY: '/elsewhere' })).toBe(import.meta.path)
    expect(existsSync(import.meta.path)).toBeTrue()
  })

  test('names the file each platform builds', () => {
    expect([libraryFileName('darwin'), libraryFileName('linux'), libraryFileName('win32')]).toEqual(['libzig-waf.dylib', 'libzig-waf.so', 'zig-waf.dll'])
  })
})
