import { describe, expect, it } from 'bun:test'
import {
  createHttpMtaEgressAdapter,
  deliverWithIpFailover,
  selectEgressIp,
} from '../src/imap/egress-router'

describe('@stacksjs/cloud egress router (IP pools, warmup overflow, failover, MTA adapter)', () => {
  const topology = {
    clusterId: 'cls_1',
    warmupOverflow: true,
    defaultPool: [
      { id: 'ip_shared', address: '203.0.113.10', status: 'active' as const, weight: 100 },
    ],
    attachedPools: [
      {
        id: 'pool_1',
        name: 'site_123',
        warmupOverflow: true,
        ips: [
          { id: 'ip_ded_1', address: '198.51.100.1', status: 'warming' as const, weight: 100, warmupDailyCap: 50, sentToday: 50 },
        ],
      },
      {
        id: 'pool_strict',
        name: 'strict_pool',
        warmupOverflow: false,
        ips: [
          { id: 'ip_ded_2', address: '198.51.100.2', status: 'active' as const, weight: 50 },
          { id: 'ip_ded_3', address: '198.51.100.3', status: 'active' as const, weight: 50 },
        ],
      },
    ],
  }

  it('rejects unknown/unattached pools with 550 and never falls back to default', () => {
    const res = selectEgressIp(topology, { poolName: 'unknown_pool' })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.smtpCode).toBe(550)
  })

  it('overflows warming pool to default pool when warmupOverflow is true', () => {
    const res = selectEgressIp(topology, { poolName: 'site_123' })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.overflowedToDefault).toBe(true)
      expect(res.ip.address).toBe('203.0.113.10')
    }
  })

  it('fails over automatically to backup IP in pool when primary egress node is down', async () => {
    const sel = selectEgressIp(topology, { poolName: 'strict_pool' }, () => 0.1)
    expect(sel.ok).toBe(true)
    if (!sel.ok) return

    const downEvents: string[] = []
    const adapter = createHttpMtaEgressAdapter({
      name: 'kumomta',
      endpointUrl: 'https://mta.internal/inject',
      fetch: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body)) as { routing: { egress_ip: string } }
        if (parsed.routing.egress_ip === sel.ip.address) {
          return new Response('egress timeout', { status: 503 })
        }
        return new Response('250 2.0.0 Ok', { status: 200 })
      },
    })

    const delivered = await deliverWithIpFailover(adapter, sel, {
      envelopeFrom: 'bounce@rp.example.com',
      recipients: ['ada@example.com'],
      rawMime: 'Subject: Test\r\n\r\nHi',
      messageId: 'm1@example.com',
    }, (ip) => { downEvents.push(ip.address) })

    expect(delivered.ok).toBe(true)
    expect(downEvents).toEqual([sel.ip.address])
    expect(delivered.usedIp.address).not.toBe(sel.ip.address)
  })
})
