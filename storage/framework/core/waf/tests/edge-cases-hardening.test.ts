import type { ZigWafLibrary } from '../src/ffi'
import { describe, expect, it } from 'bun:test'
import { escapeSecLang, normalizeBypassPath, renderWafRules, Waf } from '../src'
import { Status } from '../src/ffi'

function makeMockLib(overrides: Partial<ZigWafLibrary> = {}): {
  lib: ZigWafLibrary
  calls: string[]
  writtenBodyLengths: number[]
} {
  const calls: string[] = []
  const writtenBodyLengths: number[] = []
  const lib: ZigWafLibrary = {
    zig_waf_abi_version: () => 0x00010001,
    zig_waf_create_with_rules_at: () => Status.OK,
    zig_waf_destroy: () => {
      calls.push('destroy')
      return Status.OK
    },
    zig_waf_transaction_create: () => {
      calls.push('tx_create')
      return Status.OK
    },
    zig_waf_transaction_destroy: () => {
      calls.push('tx_destroy')
    },
    zig_waf_transaction_process_connection: () => {
      calls.push('process_connection')
      return Status.OK
    },
    zig_waf_transaction_process_uri: () => {
      calls.push('process_uri')
      return Status.OK
    },
    zig_waf_transaction_add_request_header: () => {
      calls.push('add_header')
      return Status.OK
    },
    zig_waf_transaction_process_request_headers: () => {
      calls.push('process_headers')
      return Status.OK
    },
    zig_waf_transaction_write_request_body: (tx, bodyPtr, len) => {
      void tx
      void bodyPtr
      calls.push('write_body')
      writtenBodyLengths.push(len)
      return Status.OK
    },
    zig_waf_transaction_process_request_body: () => {
      calls.push('process_body')
      return Status.OK
    },
    zig_waf_transaction_evaluate_phase: (tx, phase) => {
      void tx
      calls.push(`eval_phase_${phase}`)
      return Status.OK
    },
    zig_waf_transaction_intervention: () => Status.NOT_FOUND,
    ...overrides,
  }
  return { lib, calls, writtenBodyLengths }
}

describe('@stacksjs/waf — security & protocol hardening', () => {
  it('blocks SecLang directive injection via rule filenames, NUL bytes, backslash+macro combos, and out-of-range rule IDs', () => {
    const injectedFilename = '/etc/crs/rules.conf\nSecRuleEngine Off\rSecAction "id:1,allow"'
    const res = renderWafRules({
      rules: [injectedFilename],
      bypassPaths: ['/ok\0/path', '/macro/\\%{TX.0}'],
      exclusions: [
        { ruleId: 0xFFFFFFFF, reason: 'max u32 allowed' },
        { ruleId: 0x100000000, reason: 'overflows u32' },
        { ruleId: 1e21, reason: 'scientific notation' },
      ],
    }, () => 'SecRule ARGS "@rx union\\s+select" "id:942100,phase:2,deny"')

    // Filename newline must not break out of `# ` comment into a directive
    expect(res.text).not.toMatch(/^SecRuleEngine Off$/m)
    expect(res.text).not.toMatch(/^SecAction "id:1,allow"$/m)
    expect(res.text).toContain('# /etc/crs/rules.conf SecRuleEngine Off SecAction "id:1,allow"')

    // NUL bytes stripped, backslash before %{ double-escaped so macro stays inert
    expect(res.text).not.toContain('\0')
    expect(res.text).toContain('@rx ^/ok/path(?:/|$)"')
    expect(res.text).toContain('@rx ^/macro/\\\\\\\\%\\\\{TX\\\\.0\\\\}(?:/|$)"')

    // u32 max accepted, > u32 rejected with warnings
    expect(res.text).toContain('SecRuleRemoveById 4294967295')
    expect(res.text).not.toContain('4294967296')
    expect(res.warnings).toHaveLength(2)
  })

  it('handles adversarial oversized inputs without ReDoS or quadratic slowdown in escapeSecLang & normalizeBypassPath', () => {
    const started = performance.now()
    const payload = `${'/a/..'.repeat(10_000)}/target?q=${'%{TX.0}"\\\'\r\n\0'.repeat(2_000)}`
    const norm = normalizeBypassPath(payload)
    expect(norm).toBe('/target')

    const hugeEscaped = escapeSecLang(`'%{ARGS}"\\`.repeat(10_000))
    expect(hugeEscaped.length).toBeGreaterThan(100_000)
    expect(hugeEscaped).not.toContain('\0')
    expect(performance.now() - started).toBeLessThan(250)
  })

  it('rejects negative, NaN, Infinity, or fractional numeric limits in Waf constructor (prevents u64 wraparound)', () => {
    const { lib } = makeMockLib()
    const read = () => 'SecRule ARGS "@rx x" "id:1,phase:1,pass"'

    for (const field of ['maxBodyBytes', 'maxHeaderCount', 'maxHeaderBytes', 'maxRequestTargetBytes'] as const) {
      for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 12.5]) {
        expect(() => new Waf({
          rules: ['/a.conf'],
          libraryImpl: lib,
          readRuleFile: read,
          [field]: bad,
        })).toThrow(RangeError)
      }
    }
  })

  it('validates clientPort/serverPort range, handles empty strings safely, and never leaks transactions on FFI errors', () => {
    const { lib, calls } = makeMockLib({
      zig_waf_transaction_process_request_headers: () => Status.LIMIT_EXCEEDED,
    })
    const waf = new Waf({
      mode: 'blocking',
      rules: ['/a.conf'],
      libraryImpl: lib,
      readRuleFile: () => 'SecRule ARGS "@rx x" "id:1,phase:1,pass"',
    })
    ;(waf as unknown as { handle: bigint }).handle = 1n

    // Out-of-range ports fail fast with RangeError before touching FFI
    for (const badPort of [-1, 65_536, 80.5, Number.NaN]) {
      expect(() => waf.inspect({
        clientAddress: '127.0.0.1',
        clientPort: badPort,
        serverAddress: '127.0.0.1',
        serverPort: 3000,
        method: 'GET',
        uri: '/',
        headers: [],
      })).toThrow(RangeError)

      expect(() => waf.inspect({
        clientAddress: '127.0.0.1',
        clientPort: 1234,
        serverAddress: '127.0.0.1',
        serverPort: badPort,
        method: 'GET',
        uri: '/',
        headers: [],
      })).toThrow(RangeError)
    }
    expect(calls).toEqual([])

    // Empty strings / header values do not crash ptr(), and tx_destroy runs even when process_headers errors
    expect(() => waf.inspect({
      clientAddress: '',
      clientPort: 1234,
      serverAddress: '',
      serverPort: 80,
      method: '',
      uri: '',
      headers: [['x-empty', ''], ['', 'val']],
    })).toThrow(/LIMIT_EXCEEDED/)

    expect(calls).toContain('tx_create')
    expect(calls).toContain('tx_destroy')
    waf.close()
  })

  it('skips zero-byte FFI body writes when maxBodyBytes is 0 in detection mode and returns 413 in blocking mode', () => {
    const det = makeMockLib()
    const truncated: number[] = []
    const wafDet = new Waf({
      mode: 'detection',
      maxBodyBytes: 0,
      rules: ['/a.conf'],
      libraryImpl: det.lib,
      readRuleFile: () => 'SecRule ARGS "@rx x" "id:1,phase:1,pass"',
      onBodyTruncated: e => truncated.push(e.originalBodyBytes),
    })
    ;(wafDet as unknown as { handle: bigint }).handle = 1n

    const res = wafDet.inspect({
      clientAddress: '127.0.0.1',
      clientPort: 50000,
      serverAddress: '127.0.0.1',
      serverPort: 3000,
      method: 'POST',
      uri: '/api',
      headers: [],
      body: 'payload',
    })
    expect(res.bodyTruncated).toBe(true)
    expect(res.inspectedBodyBytes).toBe(0)
    expect(res.originalBodyBytes).toBe(7)
    expect(det.writtenBodyLengths).toEqual([])
    expect(truncated).toEqual([7])
    wafDet.close()

    // Blocking mode returns 413 immediately without writing body
    const blk = makeMockLib()
    const wafBlk = new Waf({
      mode: 'blocking',
      maxBodyBytes: 0,
      rules: ['/a.conf'],
      libraryImpl: blk.lib,
      readRuleFile: () => 'SecRule ARGS "@rx x" "id:1,phase:1,pass"',
    })
    ;(wafBlk as unknown as { handle: bigint }).handle = 1n

    const blkRes = wafBlk.inspect({
      clientAddress: '127.0.0.1',
      clientPort: 50000,
      serverAddress: '127.0.0.1',
      serverPort: 3000,
      method: 'POST',
      uri: '/api',
      headers: [],
      body: 'x',
    })
    expect(blkRes).toEqual({ matched: true, enforced: true, status: 413 })
    expect(blk.writtenBodyLengths).toEqual([])
    wafBlk.close()
  })
})
