import type { HqClient } from '@stacksjs/hq/client'
import { describe, expect, it } from 'bun:test'
import { connectedHqServices, readHqUsage } from './hq-usage'

const connected = (url: string) => ({ url, readKey: 'read-key' })

function client(answers: Record<string, unknown>): Pick<HqClient, 'getUsage'> {
  return { getUsage: async service => answers[service] as never }
}

const report = { meter: 'requests', used: 900, limit: 1000, period: '2026-12', state: 'warn', upgradeUrl: 'https://mapshq.org/dashboard/billing' }

describe('usage of the connected HQ services', () => {
  it('counts a service as connected once it has an address and a read key', () => {
    expect(connectedHqServices(undefined)).toEqual([])
    expect(connectedHqServices({
      bughq: { url: 'https://bughq.org' },
      loghq: connected('https://loghq.org'),
      mapshq: connected('https://mapshq.org'),
    })).toEqual(['loghq', 'mapshq'])
  })

  it('names each service and measures its meters against the allowance', async () => {
    const services = { mapshq: connected('https://mapshq.org') }
    const [maps] = await readHqUsage(services, client({
      mapshq: { ok: true, data: [report, { ...report, meter: 'tiles', used: 10, state: 'ok' }, { ...report, meter: 'seats', limit: null }] },
    }))

    expect(maps).toMatchObject({ service: 'mapshq', label: 'MapsHQ', url: 'https://mapshq.org', unavailable: '' })
    expect(maps!.meters.map(m => [m.meter, m.percent, m.upgradeUrl])).toEqual([
      ['requests', 90, 'https://mapshq.org/dashboard/billing'],
      ['tiles', 1, ''],
      ['seats', null, ''],
    ])
  })

  it('keeps a service that cannot be read, with the reason, beside the ones that can', async () => {
    const services = { loghq: connected('https://loghq.org'), mapshq: connected('https://mapshq.org'), statushq: connected('https://statushq.org') }
    const usage = await readHqUsage(services, client({
      loghq: { ok: false, unavailable: true, service: 'loghq', reason: 'unauthorized' },
      statushq: { ok: true, data: [] },
      mapshq: { ok: true, data: [report] },
    }))

    expect(usage.map(s => [s.label, s.meters.length, s.unavailable])).toEqual([
      ['LogHQ', 0, 'LogHQ refused the read key. Run `buddy hq:connect loghq` to get a new one.'],
      ['StatusHQ', 0, 'StatusHQ has not counted anything yet.'],
      ['MapsHQ', 1, ''],
    ])
  })

  it('never returns a read key, or a link that is not a web page', async () => {
    const usage = await readHqUsage({ mapshq: connected('http://localhost:3000') }, client({
      mapshq: { ok: true, data: [{ ...report, upgradeUrl: 'javascript:alert(1)' }] },
    }))
    expect(JSON.stringify(usage)).not.toContain('read-key')
    expect(usage[0]!.url).toBe('')
    expect(usage[0]!.meters[0]!.upgradeUrl).toBe('')
  })
})
