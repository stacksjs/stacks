import type { DnsConfig } from '@stacksjs/types'
import type { DnsProvider, DnsRecord } from '@stacksjs/ts-cloud'
import { describe, expect, it } from 'bun:test'
import {
  deleteRecordsForZone,
  nameserversEqual,
  normalizeDomain,
  ROUTE53_MAX_CHANGE_BATCH,
  updateNameservers,
} from '../src/drivers/aws'
import {
  applicationDnsHosts,
  configDnsDomains,
  desiredDnsRecords,
  dnsRecordInScope,
  dnsRecordSkipReason,
  isPublishable,
  planDnsSync,
  renderDnsConfig,
  resolveLiveRecords,
  syncDnsConfig,
} from '../src/sync'

describe('dns sync deep edge cases', () => {
  it('extracts public application hosts and dedupes subdomain boundaries', () => {
    const sites = {
      main: { domain: ['https://WWW.Example.com:443/path', 'api.example.com'] },
      redirect: { domain: 'old.example.com', redirect: 'https://example.com' },
      local: { domain: ['app.localhost', 'dev.local', 'svc.internal', 'not a host'] },
      second: { domain: 'other-domain.org.' },
    }
    expect(applicationDnsHosts(sites)).toEqual(['www.example.com', 'api.example.com', 'other-domain.org'])
    // api.example.com is a subdomain of example.com, so configDnsDomains collapses it into example.com
    expect(configDnsDomains(sites)).toEqual(['example.com', 'other-domain.org'])
    expect(configDnsDomains({}, 'https://www.fallback.dev')).toEqual(['fallback.dev'])
    expect(configDnsDomains({}, 'localhost')).toEqual([])
  })

  it('normalizes FQDNs, resolves @ apex address copying, enforces 600s min TTL, and checks zone scope', () => {
    const cfg: DnsConfig = {
      a: [
        { name: '@', address: '93.184.216.34', ttl: 60 },
        { name: 'www', address: '@', ttl: 'auto' },
        { name: 'example.com', address: '93.184.216.35', ttl: 1200 },
        { name: 'sub.example.com.', address: '93.184.216.36', ttl: 300 },
      ],
      aaaa: [
        { name: 'www', address: '@', ttl: 10 }, // no apex AAAA declared -> stays '@' and gets skipped
      ],
      cname: [
        { name: 'blog', target: '@', ttl: 100 },
      ],
      txt: [
        { name: '_dmarc', content: 'v=DMARC1; p=reject', ttl: 0 },
      ],
      mx: [
        { name: '', mailServer: 'mail.example.com', priority: 10, ttl: 3600 },
      ],
    }

    const desired = desiredDnsRecords('example.com', cfg)
    expect(desired.find(r => r.type === 'A' && r.name === 'example.com')?.ttl).toBe(600)
    expect(desired.find(r => r.type === 'A' && r.name === 'www.example.com')?.content).toBe('93.184.216.34')
    expect(desired.find(r => r.type === 'A' && r.name === 'sub.example.com')?.ttl).toBe(600)
    expect(desired.find(r => r.type === 'AAAA' && r.name === 'www.example.com')?.content).toBe('@')
    expect(desired.find(r => r.type === 'CNAME' && r.name === 'blog.example.com')?.content).toBe('example.com')
    expect(desired.find(r => r.type === 'MX' && r.name === 'example.com')?.priority).toBe(10)

    expect(dnsRecordInScope('API.Example.com.', 'example.com')).toBe(true)
    expect(dnsRecordInScope('notexample.com', 'example.com')).toBe(false)
  })

  it('rejects private/loopback/link-local IPs, unresolved @, out-of-zone names, and CNAME/policy conflicts', () => {
    const privateSamples: DnsRecord[] = [
      { name: 'a.example.com', type: 'A', content: '10.0.0.1', ttl: 600 },
      { name: 'b.example.com', type: 'A', content: '127.0.0.1', ttl: 600 },
      { name: 'c.example.com', type: 'A', content: '192.168.1.5', ttl: 600 },
      { name: 'd.example.com', type: 'A', content: '172.16.0.1', ttl: 600 },
      { name: 'e.example.com', type: 'A', content: '169.254.169.254', ttl: 600 },
      { name: 'f.example.com', type: 'A', content: '0.0.0.0', ttl: 600 },
      { name: 'g.example.com', type: 'AAAA', content: '::1', ttl: 600 },
      { name: 'h.example.com', type: 'AAAA', content: 'fe80::1', ttl: 600 },
      { name: 'i.example.com', type: 'AAAA', content: 'fc00::1', ttl: 600 },
      { name: 'j.example.com', type: 'AAAA', content: 'fd12::1', ttl: 600 },
    ]
    for (const r of privateSamples)
      expect(dnsRecordSkipReason(r, 'example.com')).toContain('private, loopback or placeholder')

    expect(dnsRecordSkipReason({ name: 'other.org', type: 'A', content: '93.184.216.34', ttl: 600 }, 'example.com')).toContain('outside the example.com zone')

    const current: DnsRecord[] = [
      { name: 'example.com', type: 'A', content: '1.2.3.4', ttl: 600 },
      { name: 'example.com', type: 'TXT', content: '"v=spf1 include:_spf.google.com ~all"', ttl: 600 },
      { name: 'cdn.example.com', type: 'CNAME', content: 'edge.cdn.net.', ttl: 600 },
    ]
    const desired: DnsRecord[] = [
      { name: 'example.com', type: 'A', content: '1.2.3.4', ttl: 600 }, // keep
      { name: 'example.com', type: 'A', content: '5.6.7.8', ttl: 600 }, // single-valued conflict -> skip
      { name: 'example.com', type: 'TXT', content: 'v=spf1 include:_spf.google.com ~all', ttl: 600 }, // unquoted match -> keep
      { name: 'example.com', type: 'TXT', content: 'v=spf1 include:amazonses.com ~all', ttl: 600 }, // SPF policy conflict -> skip
      { name: 'example.com', type: 'TXT', content: 'google-site-verification=abc', ttl: 600 }, // distinct TXT -> create
      { name: 'cdn.example.com', type: 'CNAME', content: 'EDGE.CDN.NET', ttl: 600 }, // case/dot normalized -> keep
      { name: 'cdn.example.com', type: 'TXT', content: 'cannot-coexist-with-cname', ttl: 600 }, // CNAME conflict -> skip
    ]

    const plan = planDnsSync(desired, current, { zone: 'example.com' })
    expect(plan.keep).toHaveLength(3)
    expect(plan.create).toHaveLength(1)
    expect(plan.create[0]?.content).toBe('google-site-verification=abc')
    expect(plan.skip).toHaveLength(3)
  })

  it('resolveLiveRecords does not follow CNAME into A records and escapes rendered config safely', async () => {
    const calls: string[] = []
    const live = await resolveLiveRecords('example.com', ['_dmarc.example.com', 'evil.other.com'], {
      resolveCname: async (name) => {
        calls.push(`cname:${name}`)
        return name === 'www.example.com' ? ['cdn.provider.net.'] : []
      },
      resolve4: async (name) => {
        calls.push(`a:${name}`)
        return name === 'example.com' ? ['93.184.216.34'] : []
      },
      resolve6: async () => [],
      resolveTxt: async name => (name === '_dmarc.example.com' ? [['v=DMARC1; ', 'p=none']] : []),
      resolveMx: async () => [{ priority: 10, exchange: 'mail.example.com' }],
      resolveNs: async () => ['ns1.example.com.'],
    })

    // Out-of-zone name ignored, and www CNAME short-circuited A lookup
    expect(calls).not.toContain('a:www.example.com')
    expect(calls).not.toContain('cname:evil.other.com')
    expect(live.find(r => r.name === 'www.example.com' && r.type === 'CNAME')?.content).toBe('cdn.provider.net')
    expect(live.find(r => r.name === '_dmarc.example.com' && r.type === 'TXT')?.content).toBe('v=DMARC1; p=none')

    // Injection-safe rendering (newlines, quotes, line separators)
    const rendered = renderDnsConfig('example.com\n// injected', [
      { name: 'example.com', type: 'TXT', content: '"quote\'s\\here\nline2"', ttl: 600 },
      { name: 'example.com', type: 'MX', content: 'mail.example.com', ttl: 600, priority: Number.NaN },
    ])
    expect(rendered).toContain('// Records for example.com// injected')
    expect(rendered).toContain('priority: 10')
    expect(rendered).toContain('export default dns')
  })

  it('syncDnsConfig records per-record failures and throws when provider.listRecords fails', async () => {
    const failingListProvider = {
      name: 'mock',
      listRecords: async () => ({ success: false, message: 'unauthorized', records: [] }),
    } as unknown as DnsProvider

    await expect(syncDnsConfig('example.com', { a: [{ name: '@', address: '93.184.216.34' }] }, { provider: failingListProvider })).rejects.toThrow('unauthorized')

    let attempt = 0
    const partialProvider = {
      name: 'mock',
      listRecords: async () => ({ success: true, records: [] }),
      createRecord: async (_domain: string, record: DnsRecord) => {
        attempt += 1
        if (attempt === 1) return { success: true }
        if (attempt === 2) return { success: false, message: '' }
        throw new Error(`network fail for ${record.name}`)
      },
    } as unknown as DnsProvider

    const result = await syncDnsConfig('example.com', {
      txt: [
        { name: 'one', content: 'a' },
        { name: 'two', content: 'b' },
        { name: 'three', content: 'c' },
      ],
    }, { provider: partialProvider })

    expect(result.applied).toBe(true)
    expect(result.created).toBe(1)
    expect(result.failed).toBe(2)
    expect(result.failures[0]?.reason).toContain('mock rejected the record without a message')
    expect(result.failures[1]?.reason).toContain('network fail for three.example.com')
  })

  it('renderDnsConfig omits empty a: [] on AAAA-only zones', () => {
    const rendered = renderDnsConfig('ipv6only.example.com', [
      { name: 'ipv6only.example.com', type: 'AAAA', content: '2606:2800:220:1:248:1893:25c8:1946', ttl: 600 },
    ])
    expect(rendered).not.toContain('  a: [')
    expect(rendered).toContain('  aaaa: [')
    expect(rendered).toContain('2606:2800:220:1:248:1893:25c8:1946')
  })

  it('isPublishable rejects CGNAT, multicast, unspecified, and IPv4-mapped IPv6 addresses', () => {
    const blocked: DnsRecord[] = [
      { name: 'cgnat1.example.com', type: 'A', content: '100.64.0.1', ttl: 600 },
      { name: 'cgnat2.example.com', type: 'A', content: '100.127.255.254', ttl: 600 },
      { name: 'mcast4a.example.com', type: 'A', content: '224.0.0.1', ttl: 600 },
      { name: 'mcast4b.example.com', type: 'A', content: '239.255.255.255', ttl: 600 },
      { name: 'bcast.example.com', type: 'A', content: '255.255.255.255', ttl: 600 },
      { name: 'mcast6a.example.com', type: 'AAAA', content: 'ff00::1', ttl: 600 },
      { name: 'mcast6b.example.com', type: 'AAAA', content: 'ff02::1', ttl: 600 },
      { name: 'unspec6.example.com', type: 'AAAA', content: '::', ttl: 600 },
      { name: 'mapped1.example.com', type: 'AAAA', content: '::ffff:127.0.0.1', ttl: 600 },
      { name: 'mapped2.example.com', type: 'AAAA', content: '::ffff:10.0.0.1', ttl: 600 },
      { name: 'mapped3.example.com', type: 'AAAA', content: '0:0:0:0:0:ffff:192.168.1.1', ttl: 600 },
      { name: 'mapped4.example.com', type: 'AAAA', content: '::ffff:7f00:1', ttl: 600 },
    ]
    for (const r of blocked)
      expect(isPublishable(r), `${r.type} ${r.content} should be blocked`).toBe(false)

    const allowed: DnsRecord[] = [
      { name: 'before-cgnat.example.com', type: 'A', content: '100.63.255.255', ttl: 600 },
      { name: 'after-cgnat.example.com', type: 'A', content: '100.128.0.1', ttl: 600 },
      { name: 'pub4.example.com', type: 'A', content: '93.184.216.34', ttl: 600 },
      { name: 'pub6.example.com', type: 'AAAA', content: '2606:2800:220:1:248:1893:25c8:1946', ttl: 600 },
    ]
    for (const r of allowed)
      expect(isPublishable(r), `${r.type} ${r.content} should be allowed`).toBe(true)
  })

  it('aws driver chunks >1000 Route53 delete batches, normalizes trailing dots, and never mutates nameservers', async () => {
    expect(ROUTE53_MAX_CHANGE_BATCH).toBe(1000)
    expect(normalizeDomain('https://Example.COM./')).toBe('example.com')
    expect(normalizeDomain('example.com.')).toBe('example.com')
    expect(nameserversEqual(['ns2.example.com.', 'ns1.example.com'], ['NS1.EXAMPLE.COM.', 'ns2.example.com'])).toBe(true)

    const batchSizes: number[] = []
    const recordSets = [
      { Name: 'example.com.', Type: 'NS' },
      { Name: 'example.com.', Type: 'SOA' },
      ...Array.from({ length: 2505 }, (_, i) => ({ Name: `r${i}.example.com.`, Type: 'TXT' })),
    ]
    const mockRoute53 = {
      listHostedZonesByName: async () => ({ HostedZones: [{ Id: '/hostedzone/Z123', Name: 'example.com.' }] }),
      listResourceRecordSets: async () => ({ ResourceRecordSets: recordSets, IsTruncated: false }),
      changeResourceRecordSets: async (input: any) => {
        batchSizes.push(input.ChangeBatch.Changes.length)
        return {}
      },
    }

    const res = await deleteRecordsForZone(mockRoute53 as any, 'example.com.')
    expect(res.isOk).toBe(true)
    expect(batchSizes).toEqual([1000, 1000, 505])

    // updateNameservers must not mutate caller's array and must normalize trailing dots
    const callerNameservers = ['ns-3.awsdns.org.', 'ns-1.awsdns.com.', 'ns-2.awsdns.net.']
    const snapshot = [...callerNameservers]
    let updateCalled = false
    const resultSame = await updateNameservers(callerNameservers, 'example.com.', {
      getCurrentNameservers: async () => ['ns-1.awsdns.com', 'ns-2.awsdns.net', 'ns-3.awsdns.org'],
      updateDomainNameservers: async () => { updateCalled = true },
      writeConfig: () => {},
    })
    expect(resultSame).toBe(true)
    expect(updateCalled).toBe(false)
    expect(callerNameservers).toEqual(snapshot)

    // A refused update answers false, so domains:add can say what to do by hand.
    expect(await updateNameservers(callerNameservers, 'example.com', {
      getCurrentNameservers: async () => ['ns-old.registrar.net'],
      updateDomainNameservers: async () => { throw new Error('AccessDenied') },
      writeConfig: () => {},
    })).toBe(false)

    let writtenNameservers: string[] = []
    const resultUpdated = await updateNameservers(callerNameservers, 'example.com.', {
      getCurrentNameservers: async () => ['ns-old.registrar.net'],
      updateDomainNameservers: async () => { updateCalled = true },
      writeConfig: (ns) => { writtenNameservers = ns },
    })
    expect(resultUpdated).toBe(true)
    expect(updateCalled).toBe(true)
    expect(callerNameservers).toEqual(snapshot)
    expect(writtenNameservers).toEqual(['ns-3.awsdns.org', 'ns-1.awsdns.com', 'ns-2.awsdns.net'])
  })
})
