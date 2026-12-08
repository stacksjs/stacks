import { describe, expect, test } from 'bun:test'
import { dnsRecordSkipReason, isPublishable, planDnsSync } from '../src/sync'

describe('Wave 3 DNS hardening (#37)', () => {
  test('blocks IPv6 documentation (2001:db8::/32) and discard (0100::/64) prefixes', () => {
    expect(isPublishable({ name: 'a.example.com', type: 'AAAA', content: '2001:db8::1' })).toBe(false)
    expect(isPublishable({ name: 'a.example.com', type: 'AAAA', content: '2001:0db8:85a3::8a2e:370:7334' })).toBe(false)
    expect(isPublishable({ name: 'a.example.com', type: 'AAAA', content: '0100::1' })).toBe(false)
    expect(isPublishable({ name: 'a.example.com', type: 'AAAA', content: '100::dead:beef' })).toBe(false)
    // Public global unicast IPv6 remains publishable
    expect(isPublishable({ name: 'a.example.com', type: 'AAAA', content: '2606:4700:4700::1111' })).toBe(true)
  })

  test('rejects apex CNAME records with a clear skip reason', () => {
    const reason = dnsRecordSkipReason(
      { name: 'example.com', type: 'CNAME', content: 'target.example.net' },
      'example.com',
    )
    expect(reason).toContain('CNAME')
    expect(reason).toContain('apex')

    // Subdomain CNAME is still valid
    const subReason = dnsRecordSkipReason(
      { name: 'www.example.com', type: 'CNAME', content: 'target.example.net' },
      'example.com',
    )
    expect(subReason).toBeNull()
  })

  test('canonicalizes IPv6 AAAA addresses so equivalent forms are kept rather than duplicated', () => {
    const plan = planDnsSync(
      [{ name: 'example.com', type: 'AAAA', content: '2606:4700:4700:0000:0000:0000:0000:1111' }],
      [{ name: 'example.com', type: 'AAAA', content: '2606:4700:4700::1111' }],
      { zone: 'example.com' },
    )
    expect(plan.create).toHaveLength(0)
    expect(plan.keep).toHaveLength(1)
  })
})
