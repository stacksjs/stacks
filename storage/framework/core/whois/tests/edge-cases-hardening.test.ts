import Net from 'node:net'
import { describe, expect, it } from 'bun:test'
import {
  batchWhois,
  encodeIPv6,
  extractWhoisReferral,
  getTLD,
  rdapLookup,
  validateWhoisTarget,
  whois,
  WhoIsParser,
} from '../src'
import { shallowCopy } from '../src/utils'

describe('@stacksjs/whois Round 2 hardening', () => {
  it('blocks trailing-dot FQDN, metadata.goog, IPv6 private/multicast, and invalid ports in validateWhoisTarget', () => {
    const blockedHosts = [
      'localhost.',
      'sub.localhost.',
      'metadata.google.internal.',
      'metadata.goog',
      'metadata.goog.',
      'service.internal.',
      'printer.local.',
      '0.0.0.0',
      '100.64.0.1',
      '172.16.0.1',
      '192.168.0.1',
      '224.0.0.1',
      '::',
      'fe80::1',
      'fc00::1',
      'fd00::1',
      'ff02::1',
      '::ffff:169.254.169.254',
    ]

    for (const host of blockedHosts) {
      expect(() => validateWhoisTarget(host, 43)).toThrow(/Disallowed private or loopback/i)
    }

    for (const badHost of ['', '   ', 'whois.example.com/path', 'user@whois.example.com', 'whois.example.com\r\n']) {
      expect(() => validateWhoisTarget(badHost, 43)).toThrow(/Invalid WHOIS server host/i)
    }

    for (const badPort of [0, -1, 65536, 43.5, Number.NaN]) {
      expect(() => validateWhoisTarget('whois.verisign-grs.com', badPort, { allowCustomPort: true })).toThrow(/Invalid WHOIS server port/i)
    }
  })

  it('rejects CRLF and control-character injection at top-level whois() and rdapLookup() without swallowing errors', async () => {
    await expect(whois('example.com\r\nEXTRA', false, { server: 'whois.verisign-grs.com' }))
      .rejects.toThrow(/control characters/i)
    await expect(whois('example.com\nEXTRA', true, { server: 'whois.verisign-grs.com' }))
      .rejects.toThrow(/control characters/i)
    await expect(whois('example.com\0', false, { server: 'whois.verisign-grs.com' }))
      .rejects.toThrow(/control characters/i)
    await expect(rdapLookup('example.com\r\nGET / HTTP/1.1'))
      .rejects.toThrow(/control characters/i)
  })

  it('normalizes uppercase, whitespace, and trailing dots in getTLD()', () => {
    expect(getTLD('EXAMPLE.COM')).toBe('com')
    expect(getTLD('example.com.')).toBe('com')
    expect(getTLD('  Sub.EXAMPLE.ORG.  ')).toBe('org')
    expect(getTLD('site.jpn.com.')).toBe('jpn.com')
  })

  it('encodes valid IPv6 forms (full, compressed, embedded IPv4, zone ID) and rejects malformed IPv6', () => {
    expect(encodeIPv6('::1').toString('hex')).toBe('00000000000000000000000000000001')
    expect(encodeIPv6('[::]').toString('hex')).toBe('00000000000000000000000000000000')
    expect(encodeIPv6('fe80::1%eth0').toString('hex')).toBe('fe800000000000000000000000000001')
    expect(encodeIPv6('::ffff:192.0.2.128').toString('hex')).toBe('00000000000000000000ffffc0000280')
    expect(encodeIPv6('2001:0db8:0000:0000:0000:ff00:0042:8329').toString('hex'))
      .toBe('20010db8000000000000ff0000428329')

    for (const bad of ['', ':::', '1::2::3', '2001:db8:1:2:3:4:5:6:7', '2001:zzzz::1', '::ffff:999.0.0.1', '1:2:3']) {
      expect(() => encodeIPv6(bad)).toThrow(/Invalid/i)
    }
  })

  it('handles WHOIS parser edge cases, referral sanitization, and shallowCopy isolation', () => {
    const raw = [
      'Domain Name: ACME.COM',
      'Registrar:',
      '   Acme Domains Inc.',
      'Creation Date: 2021-03-15T12:34:56Z',
      'Domain Status: ok https://icann.org/epp#ok',
      'Record maintained by Example NIC',
      'Domain Name: SHOULD-BE-IGNORED.COM',
    ].join('\r\n')

    const parsed = WhoIsParser.parseData(raw, null)
    expect(parsed['Domain Name']).toBe('ACME.COM')
    expect(parsed.Registrar).toBe('Acme Domains Inc.')
    expect(parsed['Creation Date']).toBe('2021-03-15T12:34:56Z')
    expect(parsed['Domain Status']).toEqual(['ok https://icann.org/epp#ok'])

    // Referral extraction rejects non-43 ports or invalid host tokens
    expect(extractWhoisReferral('ReferralServer: whois://whois.example.com:8080\n')).toBeNull()
    expect(extractWhoisReferral('Whois Server: https://whois.example.com/extra\n')).toBe('whois.example.com')

    // shallowCopy isolates nested arrays/objects
    const template = { 'Domain Status': [] as string[], 'Domain Name': '' }
    const copy = shallowCopy(template)
    copy['Domain Status'].push('clientHold')
    expect(template['Domain Status']).toEqual([])
  })

  it('accumulates all results across multiple parallel batches in batchWhois() against a local mock TCP server', async () => {
    const server = Net.createServer((socket) => {
      socket.once('data', (chunk) => {
        const domain = chunk.toString('utf8').trim()
        socket.end(`Domain Name: ${domain.toUpperCase()}\r\nRegistrar: MockReg\r\n`)
      })
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as Net.AddressInfo

    try {
      const domains = ['a.com', 'b.com', 'c.com', 'd.com', 'e.com']
      const results = await batchWhois(domains, true, 2, true, {
        server: '127.0.0.1',
        serverPort: port,
        allowPrivateHost: true,
        allowCustomPort: true,
        follow: 0,
      })

      expect(results).toHaveLength(5)
      expect(results.map(r => r.parsedData?.['Domain Name'])).toEqual([
        'A.COM',
        'B.COM',
        'C.COM',
        'D.COM',
        'E.COM',
      ])
    }
    finally {
      server.close()
    }
  })
})
