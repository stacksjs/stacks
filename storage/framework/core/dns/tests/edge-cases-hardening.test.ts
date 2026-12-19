import type { DnsConfig } from '@stacksjs/types'
import type { DnsRecord } from '@stacksjs/ts-cloud'
import { describe, expect, it } from 'bun:test'
import { deleteRecordsForZone, nameserversEqual, normalizeDomain } from '../src/drivers/aws'
import { desiredDnsRecords, planDnsSync, renderDnsConfig, syncDnsConfig } from '../src/sync'

describe('@stacksjs/dns Round 2 hardening', () => {
  it('sanitizes NaN, Infinity, negative, fractional, and >INT32_MAX TTL values and normalizes zone casing/dots', () => {
    const cfg: DnsConfig = {
      a: [
        { name: '@', address: '93.184.216.34', ttl: Number.NaN },
        { name: 'API', address: '93.184.216.35', ttl: Number.POSITIVE_INFINITY },
        { name: 'neg', address: '93.184.216.36', ttl: -300 },
        { name: 'frac', address: '93.184.216.37', ttl: 900.9 },
        { name: 'huge', address: '93.184.216.38', ttl: 9_999_999_999 },
      ],
    }

    const records = desiredDnsRecords('Example.COM..', cfg)
    expect(records.map(r => r.name)).toEqual([
      'example.com',
      'api.example.com',
      'neg.example.com',
      'frac.example.com',
      'huge.example.com',
    ])
    expect(records.map(r => r.ttl)).toEqual([600, 600, 600, 900, 2_147_483_647])
  })

  it('prevents intra-plan duplicates and RFC-violating CNAME/SPF/DMARC/A conflicts within desired records', () => {
    const desired: DnsRecord[] = [
      // Duplicate identical TXT -> second becomes keep, only 1 created
      { name: 'example.com', type: 'TXT', content: 'verification=abc', ttl: 600 },
      { name: 'example.com', type: 'TXT', content: '"verification=abc"', ttl: 600 },
      // Two SPF records -> second skipped as policy conflict
      { name: 'example.com', type: 'TXT', content: 'v=spf1 include:_spf.google.com ~all', ttl: 600 },
      { name: 'example.com', type: 'TXT', content: 'v=spf1 include:mailgun.org ~all', ttl: 600 },
      // Two DMARC records at _dmarc -> second skipped as policy conflict
      { name: '_dmarc.example.com', type: 'TXT', content: 'v=DMARC1; p=quarantine', ttl: 600 },
      { name: '_dmarc.example.com', type: 'TXT', content: 'v=DMARC1; p=reject', ttl: 600 },
      // Two distinct DKIM selectors -> both created (different names)
      { name: 's1._domainkey.example.com', type: 'TXT', content: 'v=DKIM1; k=rsa; p=AAA', ttl: 600 },
      { name: 's2._domainkey.example.com', type: 'TXT', content: 'v=DKIM1; k=rsa; p=BBB', ttl: 600 },
      // CNAME followed by TXT at same name -> TXT skipped
      { name: 'cdn.example.com', type: 'CNAME', content: 'edge.cdn.example', ttl: 600 },
      { name: 'cdn.example.com', type: 'TXT', content: 'conflict-with-cname', ttl: 600 },
      // Two different A records at same name -> second skipped (single-valued)
      { name: 'app.example.com', type: 'A', content: '93.184.216.34', ttl: 600 },
      { name: 'app.example.com', type: 'A', content: '93.184.216.35', ttl: 600 },
      // Two MX records with different priorities -> both allowed and created
      { name: 'example.com', type: 'MX', content: 'mx1.example.com', ttl: 600, priority: 10 },
      { name: 'example.com', type: 'MX', content: 'mx2.example.com', ttl: 600, priority: 20 },
    ]

    const plan = planDnsSync(desired, [], { zone: 'example.com' })
    expect(plan.create).toHaveLength(9)
    expect(plan.keep).toHaveLength(1)
    expect(plan.skip).toHaveLength(4)
    expect(plan.skip.every(s => s.reason.includes('conflicting record'))).toBe(true)
  })

  it('syncDnsConfig dryRun never calls provider writes and uses custom resolver cleanly', async () => {
    const result = await syncDnsConfig('example.com', {
      txt: [
        { name: '_dmarc', content: 'v=DMARC1; p=reject' },
        { name: '@', content: 'v=spf1 -all' },
      ],
    }, {
      dryRun: true,
      resolver: {
        resolve4: async () => [],
        resolve6: async () => [],
        resolveCname: async () => [],
        resolveTxt: async name => (name === '_dmarc.example.com' ? [['v=DMARC1; p=reject']] : []),
        resolveMx: async () => [],
        resolveNs: async () => [],
      },
    })

    expect(result.applied).toBe(false)
    expect(result.provider).toBeNull()
    expect(result.created).toBe(0)
    expect(result.kept).toBe(1)
    expect(result.plan.create).toHaveLength(1)
    expect(result.plan.create[0]?.content).toBe('v=spf1 -all')
  })

  it('handles Route53 pagination across multiple pages and batch-delete fallback to individual deletion', async () => {
    let listCalls = 0
    const changeBatchSizes: number[] = []
    const deletedNames: string[] = []

    const mockRoute53 = {
      listHostedZonesByName: async () => ({
        HostedZones: [{ Id: '/hostedzone/Z999', Name: 'example.com.' }],
      }),
      listResourceRecordSets: async (params: any) => {
        listCalls++
        if (!params.StartRecordName) {
          return {
            IsTruncated: true,
            NextRecordName: 'b.example.com.',
            NextRecordType: 'TXT',
            ResourceRecordSets: [
              { Name: 'example.com.', Type: 'NS' },
              { Name: 'example.com.', Type: 'SOA' },
              { Name: 'a.example.com.', Type: 'A' },
            ],
          }
        }
        return {
          IsTruncated: false,
          ResourceRecordSets: [
            { Name: 'b.example.com.', Type: 'TXT' },
            { Name: 'fail.example.com.', Type: 'TXT' },
          ],
        }
      },
      changeResourceRecordSets: async (params: any) => {
        const changes = params.ChangeBatch.Changes
        changeBatchSizes.push(changes.length)
        if (changes.length > 1)
          throw new Error('Batch rejected')
        const name = changes[0].ResourceRecordSet.Name
        if (name === 'fail.example.com.')
          throw new Error('Cannot delete locked record')
        deletedNames.push(name)
        return {}
      },
    }

    const res = await deleteRecordsForZone(mockRoute53 as any, 'https://Example.COM./')
    expect(listCalls).toBe(2)
    expect(changeBatchSizes).toEqual([3, 1, 1, 1])
    expect(deletedNames).toEqual(['a.example.com.', 'b.example.com.'])
    expect(res.isErr).toBe(true)

    // Invalid empty domain fails cleanly
    const bad = await deleteRecordsForZone(mockRoute53 as any, '')
    expect(bad.isErr).toBe(true)

    // Helper checks
    expect(normalizeDomain(undefined)).toBeUndefined()
    expect(nameserversEqual(['ns1.a.com'], ['ns1.a.com', 'ns2.a.com'])).toBe(false)
    expect(renderDnsConfig('example.com', [])).toContain('export default dns')
  })
})

it('never deletes from a partial Route53 listing with a missing or repeated cursor', async () => {
  for (const next of [{}, { NextRecordName: 'a.example.com.', NextRecordType: 'A' }]) {
    let reads = 0
    let writes = 0
    const route53 = {
      listHostedZonesByName: async () => ({ HostedZones: [{ Id: 'zone', Name: 'example.com.' }] }),
      listResourceRecordSets: async () => ({
        ResourceRecordSets: [{ Name: 'app.example.com.', Type: 'A' }],
        IsTruncated: ++reads < 3,
        ...next,
      }),
      changeResourceRecordSets: async () => { writes++; return {} },
    }
    const result = await deleteRecordsForZone(route53 as never, 'example.com')
    expect(result.isErr).toBe(true)
    expect(writes).toBe(0)
    expect(reads).toBeLessThan(3)
  }
})

it('requires an unambiguous final Route53 page before deleting records', async () => {
  for (const pagination of [
    {},
    { NextRecordName: 'more.example.com.' },
    { IsTruncated: 0, NextRecordType: 'A' },
    { IsTruncated: false, NextRecordName: 'more.example.com.' },
    { IsTruncated: false, NextRecordType: 'A' },
    { IsTruncated: false, NextRecordIdentifier: 'more' },
  ]) {
    let writes = 0
    const route53 = {
      listHostedZonesByName: async () => ({ HostedZones: [{ Id: 'zone', Name: 'example.com.' }] }),
      listResourceRecordSets: async () => ({
        ResourceRecordSets: [{ Name: 'app.example.com.', Type: 'A' }],
        ...pagination,
      }),
      changeResourceRecordSets: async () => { writes++; return {} },
    }
    const result = await deleteRecordsForZone(route53 as never, 'example.com')
    expect(result.isErr).toBe(true)
    expect(writes).toBe(0)
  }
})
