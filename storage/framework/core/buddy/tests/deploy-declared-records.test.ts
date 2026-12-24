import { describe, expect, it } from 'bun:test'
import { reconcileCloudDnsRecords } from '../src/commands/deploy-declared-records'

interface ZoneRecord { name: string, type: string, content: string, ttl?: number, proxied?: boolean }

function setup(existing: ZoneRecord[] = [], refuse?: string) {
  const zone = [...existing]
  const lines: string[] = []
  const write = (kind: string) => (message: string) => { lines.push(`${kind} ${message.trim()}`) }
  const save = async (_zone: string, record: ZoneRecord) => {
    if (refuse)
      return { success: false, message: refuse }
    const at = zone.findIndex(r => r.name === record.name && r.type === record.type)
    if (at === -1)
      zone.push(record)
    else
      zone[at] = record
    return { success: true }
  }
  const provider = {
    name: 'fake',
    listRecords: async () => ({ success: true, records: [...zone] }),
    createRecord: save,
    upsertRecord: save,
    deleteRecord: async () => ({ success: true }),
  }
  return { zone, lines, provider: provider as any, logger: { info: write('info'), success: write('success'), warn: write('warn') } }
}

function cloud(records: unknown[], domain: string | undefined = 'example.com') {
  return { infrastructure: { dns: { provider: 'cloudflare', domain, records } } } as any
}

const status = { type: 'A', name: 'status', content: '203.0.113.7', proxied: true }

describe('infrastructure.dns.records on deploy', () => {
  it('creates a declared record, proxied when asked, and then leaves it alone', async () => {
    const { zone, lines, provider, logger } = setup()
    await reconcileCloudDnsRecords(cloud([status]), async () => provider, logger)
    expect(zone).toEqual([{ name: 'status.example.com', type: 'A', content: '203.0.113.7', ttl: 3600, proxied: true }])
    expect(lines).toEqual(['success DNS: A status.example.com → 203.0.113.7 (created)'])

    await reconcileCloudDnsRecords(cloud([status]), async () => provider, logger)
    expect(zone).toHaveLength(1)
    expect(lines.at(-1)).toBe('info DNS: A status.example.com → 203.0.113.7 (unchanged)')
  })

  it('updates a declared record that points elsewhere and touches nothing else', async () => {
    const other = { name: 'mail.example.com', type: 'A', content: '203.0.113.9' }
    const { zone, provider, logger } = setup([other, { name: 'status.example.com', type: 'A', content: '203.0.113.1', proxied: true }])
    await reconcileCloudDnsRecords(cloud([status]), async () => provider, logger)
    expect(zone).toHaveLength(2)
    expect(zone[0]).toEqual(other)
    expect(zone[1]).toMatchObject({ name: 'status.example.com', content: '203.0.113.7' })
  })

  it('says why a record did not land, and never fails the deploy', async () => {
    const refused = setup([], 'zone is locked')
    await reconcileCloudDnsRecords(cloud([status]), async () => refused.provider, refused.logger)
    expect(refused.lines).toEqual(['warn DNS: A status.example.com → 203.0.113.7 failed: zone is locked'])

    const none = setup()
    await reconcileCloudDnsRecords(cloud([status]), async () => undefined, none.logger)
    expect(none.lines[0]).toContain('no configured DNS provider manages example.com')

    const thrown = setup()
    await reconcileCloudDnsRecords(cloud([status]), async () => { throw new Error('offline') }, thrown.logger)
    expect(thrown.lines[0]).toContain('offline')

    const zoneless = setup()
    await reconcileCloudDnsRecords({ infrastructure: { dns: { records: [status] } } } as any, async () => zoneless.provider, zoneless.logger)
    expect(zoneless.lines[0]).toContain('infrastructure.dns.domain is not set')
  })

  it('does nothing, not even look for a provider, without declared records', async () => {
    const { lines, logger } = setup()
    await reconcileCloudDnsRecords(cloud([]), async () => { throw new Error('asked') }, logger)
    expect(lines).toEqual([])
  })
})
