import Net from 'node:net'
import { describe, expect, it } from 'bun:test'
import {
  extractWhoisReferral,
  findWhoIsServer,
  getTLD,
  getWhoIsServer,
  parseIanaWhoisServer,
  rdapLookup,
  validateWhoisTarget,
  whois,
} from '../src'

describe('@stacksjs/whois parsing & TLD resolution edge cases', () => {
  it('parses anchored IANA whois fields and ignores empty whois lines or prose mentions', () => {
    expect(parseIanaWhoisServer('domain: app\nwhois: whois.nic.google\nstatus: ACTIVE\n')).toBe('whois.nic.google')
    // RDAP-only TLD with empty whois: must NOT spill over onto the next line ("status:")
    expect(parseIanaWhoisServer('domain: dev\nwhois:\nstatus: ACTIVE\n')).toBe('')
    // Inline prose mention of "whois:" must not match
    expect(parseIanaWhoisServer('remarks: please contact the whois: team at nic\n')).toBe('')
    // Tabs and extra spaces
    expect(parseIanaWhoisServer('whois:\t  whois.nic.io   \r\n')).toBe('whois.nic.io')
    expect(parseIanaWhoisServer('')).toBe('')
  })

  it('extracts multi-part and single-part TLDs accurately', () => {
    expect(getTLD('example.com')).toBe('com')
    expect(getTLD('sub.domain.example.org')).toBe('org')
    expect(getTLD('bbc.co.uk')).toBe('uk')
    expect(getTLD('localhost')).toBe('localhost')
  })

  it('resolves canonical whois server for com, fixed centralnic entries, and undefined for nonexistent TLDs', () => {
    expect(getWhoIsServer('com')).toBe('whois.verisign-grs.com')
    expect(getWhoIsServer('jpn.com')).toBe('whois.centralnic.net')
    expect(getWhoIsServer('web.com')).toBe('whois.centralnic.net')
    expect(getWhoIsServer('definitelynotarealtld12345' as any)).toBeUndefined()
  })

  it('guards against SSRF and arbitrary port scanning via validateWhoisTarget and whois()', async () => {
    expect(() => validateWhoisTarget('whois.verisign-grs.com', 43)).not.toThrow()
    expect(() => validateWhoisTarget('127.0.0.1', 43)).toThrow('Disallowed private or loopback')
    expect(() => validateWhoisTarget('169.254.169.254', 43)).toThrow('Disallowed private or loopback')
    expect(() => validateWhoisTarget('10.0.0.5', 43)).toThrow('Disallowed private or loopback')
    expect(() => validateWhoisTarget('::1', 43)).toThrow('Disallowed private or loopback')
    expect(() => validateWhoisTarget('::ffff:127.0.0.1', 43)).toThrow('Disallowed private or loopback')
    expect(() => validateWhoisTarget('localhost', 43)).toThrow('Disallowed private or loopback')
    expect(() => validateWhoisTarget('whois.verisign-grs.com', 22)).toThrow('Disallowed WHOIS port 22')
    expect(() => validateWhoisTarget('whois.verisign-grs.com', 6379)).toThrow('Disallowed WHOIS port 6379')

    await expect(whois('example.com', false, { server: '169.254.169.254' })).rejects.toThrow('Disallowed private or loopback')
    await expect(whois('example.com', false, { server: 'whois.verisign-grs.com', serverPort: 8080 })).rejects.toThrow('Disallowed WHOIS port 8080')
  })

  it('honors parse = false without parsing and parse = true with parsing', async () => {
    const server = Net.createServer((socket) => {
      socket.once('data', () => {
        socket.end([
          'Domain Name: EXAMPLE.COM',
          'Registrar: Example Registrar LLC',
          'Domain Status: clientTransferProhibited',
          '',
        ].join('\r\n'))
      })
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as Net.AddressInfo

    try {
      const rawOnly = await whois('example.com', false, {
        server: '127.0.0.1',
        serverPort: port,
        allowPrivateHost: true,
        allowCustomPort: true,
        follow: 0,
      })
      expect(rawOnly._raw).toContain('Domain Name: EXAMPLE.COM')
      expect(rawOnly.parsedData).toBeNull()

      const parsed = await whois('example.com', true, {
        server: '127.0.0.1',
        serverPort: port,
        allowPrivateHost: true,
        allowCustomPort: true,
        follow: 0,
      })
      expect(parsed._raw).toContain('Domain Name: EXAMPLE.COM')
      expect(parsed.parsedData?.['Domain Name']).toBe('EXAMPLE.COM')
      expect(parsed.parsedData?.Registrar).toBe('Example Registrar LLC')
    }
    finally {
      server.close()
    }
  })

  it('URL-encodes TLD and sets a timeout signal in findWhoIsServer', async () => {
    const originalFetch = globalThis.fetch
    let seenUrl = ''
    let hasSignal = false
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      seenUrl = String(input)
      hasSignal = init?.signal instanceof AbortSignal
      return new Response('domain: app\nwhois: whois.nic.google\n', { status: 200 })
    }) as typeof fetch

    try {
      const server = await findWhoIsServer('app&foo=bar', 5000)
      expect(server).toBe('whois.nic.google')
      expect(seenUrl).toContain('app%26foo%3Dbar')
      expect(hasSignal).toBe(true)
    }
    finally {
      globalThis.fetch = originalFetch
    }
  })

  it('extracts referral WHOIS servers and ignores unsafe/empty referrals', () => {
    expect(extractWhoisReferral('Domain Name: EXAMPLE.COM\nRegistrar WHOIS Server: whois.registrar.example\n')).toBe('whois.registrar.example')
    expect(extractWhoisReferral('ReferralServer: whois://whois.arin.net:43\n')).toBe('whois.arin.net')
    expect(extractWhoisReferral('refer:        whois.nic.io\n')).toBe('whois.nic.io')
    expect(extractWhoisReferral('No referral here\n')).toBeNull()
  })

  it('supports RDAP HTTPS lookup and fallback', async () => {
    const rdapServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return Response.json({
          ldhName: 'example.dev',
          status: ['client transfer prohibited'],
          events: [
            { eventAction: 'registration', eventDate: '2020-01-01T00:00:00Z' },
            { eventAction: 'expiration', eventDate: '2030-01-01T00:00:00Z' },
            { eventAction: 'last changed', eventDate: '2024-06-01T00:00:00Z' },
          ],
          entities: [
            {
              roles: ['registrar'],
              vcardArray: ['vcard', [['fn', {}, 'text', 'RDAP Registrar Inc.']]],
            },
          ],
        })
      },
    })

    try {
      // By default HTTP/private RDAP endpoints are rejected
      await expect(rdapLookup('example.dev', { endpoint: rdapServer.url.href })).rejects.toThrow('RDAP endpoint must use HTTPS')

      const res = await rdapLookup('example.dev', {
        endpoint: rdapServer.url.href,
        allowPrivateHost: true,
      })
      expect(res.parsedData?.['Domain Name']).toBe('example.dev')
      expect(res.parsedData?.Registrar).toBe('RDAP Registrar Inc.')
      expect(res.parsedData?.['Creation Date']).toBe('2020-01-01T00:00:00Z')
      expect(res.parsedData?.['Registry Expiry Date']).toBe('2030-01-01T00:00:00Z')
      expect(res.parsedData?.['Domain Status']).toEqual(['client transfer prohibited'])
    }
    finally {
      rdapServer.stop(true)
    }
  })
})
