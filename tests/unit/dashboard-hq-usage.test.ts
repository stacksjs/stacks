/**
 * Connected HQ service usage on the dashboard Health page (stacksjs/stacks#3746).
 *
 * Verifies:
 *   - zero connected services makes no network calls and returns `[]`
 *   - every connected service is labelled via `HQ_SERVICE_LABELS` and read via
 *     `createHqClient().getUsage()`
 *   - an unreadable service keeps its place with a secret-free reason
 *   - `upgradeUrl` appears only once a meter reaches 80% of its allowance and
 *     passes URL scheme validation
 *   - `DashboardHealthAction` includes `hqServices` and `HealthDashboard.stx`
 *     renders nothing new when no service is connected
 */
import { dashboardSource } from './dashboard-source'
import { resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { HQ_SERVICE_LABELS } from '@stacksjs/hq/registry'
import { confirmationCode, createHqService } from '@stacksjs/hq/service'
import { createMemoryHqAdapter } from '@stacksjs/hq/testing'
import { describeHqUsageUnavailable, readConnectedHqUsage, safeUpgradeUrl } from '../../storage/framework/defaults/app/Actions/Dashboard/hq-usage'

async function connectedService(
  serviceName: 'bughq' | 'loghq' | 'mapshq',
  meters: Array<{ meter: string, used: number, limit: number | null, upgradeUrl?: string }>,
) {
  const adapter = createMemoryHqAdapter({
    service: serviceName,
    meters,
  })
  const service = createHqService(adapter)
  const start = await service.startConnect(new Request(`https://${serviceName}.test/api/cli/connect`, { method: 'POST' }))
  const { code } = await start.json() as { code: string }
  await service.approveConnect(code, { id: 'owner-1' }, await confirmationCode(code))
  const poll = await service.pollConnect(new Request(`https://${serviceName}.test/api/cli/connect/${code}`))
  const grant = await poll.json() as { readKey: string }
  return { service, readKey: grant.readKey }
}

describe('readConnectedHqUsage (stacksjs/stacks#3746)', () => {
  test('makes zero network calls and returns an empty list when no HQ service is connected', async () => {
    let calls = 0
    const fetchStub = async (): Promise<Response> => {
      calls++
      return new Response('[]', { status: 200 })
    }

    const result = await readConnectedHqUsage({
      services: {
        bughq: { url: 'https://bughq.org', readKey: '' },
        mapshq: { url: 'https://mapshq.org' },
        loghq: null,
      },
      fetch: fetchStub,
    })

    expect(result).toEqual([])
    expect(calls).toBe(0)
  })

  test('reads connected services end to end with HQ_SERVICE_LABELS and applies the 80% upgrade link threshold', async () => {
    const bughq = await connectedService('bughq', [
      { meter: 'errors', used: 79, limit: 100 },
      { meter: 'replays', used: 80, limit: 100 },
    ])
    const mapshq = await connectedService('mapshq', [
      { meter: 'geocodes', used: 950, limit: 1000 },
      { meter: 'tiles', used: 42, limit: null },
    ])

    const result = await readConnectedHqUsage({
      services: {
        bughq: { url: 'https://bughq.test', readKey: bughq.readKey },
        mapshq: { url: 'https://mapshq.test', readKey: mapshq.readKey },
      },
      fetch: async (url, init) => {
        const target = url.startsWith('https://mapshq.test') ? mapshq.service : bughq.service
        return (await target.handle(new Request(url, init)))!
      },
    })

    expect(result).toEqual([
      {
        service: 'bughq',
        label: HQ_SERVICE_LABELS.bughq,
        meters: [
          { meter: 'errors', used: 79, limit: 100, percent: 79, period: expect.any(String), state: 'ok' },
          {
            meter: 'replays',
            used: 80,
            limit: 100,
            percent: 80,
            period: expect.any(String),
            state: 'warn',
            upgradeUrl: 'https://bughq.test/pricing',
          },
        ],
      },
      {
        service: 'mapshq',
        label: HQ_SERVICE_LABELS.mapshq,
        meters: [
          {
            meter: 'geocodes',
            used: 950,
            limit: 1000,
            percent: 95,
            period: expect.any(String),
            state: 'warn',
            upgradeUrl: 'https://mapshq.test/pricing',
          },
          { meter: 'tiles', used: 42, limit: null, percent: null, period: expect.any(String), state: 'ok' },
        ],
      },
    ])

    // Below 80% and unlimited meters must not expose an upgradeUrl.
    expect(result[0]!.meters[0]!.upgradeUrl).toBeUndefined()
    expect(result[1]!.meters[1]!.upgradeUrl).toBeUndefined()
  })

  test('keeps an unreadable service in its place with a secret-free reason while sibling services still load', async () => {
    const mapshq = await connectedService('mapshq', [
      { meter: 'geocodes', used: 120, limit: 1000 },
    ])
    const secretReadKey = 'loghq_read_super_secret_token_value'

    const result = await readConnectedHqUsage({
      services: {
        bughq: { url: 'https://bughq.test', readKey: 'bughq_read_rejected' },
        loghq: { url: 'https://loghq.test', readKey: secretReadKey },
        statushq: { url: 'https://statushq.test', readKey: 'statushq_read_empty' },
        mapshq: { url: 'https://mapshq.test', readKey: mapshq.readKey },
      },
      fetch: async (url, init) => {
        if (url.startsWith('https://bughq.test'))
          return new Response(JSON.stringify({ error: 'invalid key' }), { status: 401 })
        if (url.startsWith('https://loghq.test'))
          throw new TypeError(`connect ECONNREFUSED (${secretReadKey})`)
        if (url.startsWith('https://statushq.test'))
          return new Response('[]', { status: 200 })

        return (await mapshq.service.handle(new Request(url, init)))!
      },
    })

    expect(result.map(entry => entry.service)).toEqual(['bughq', 'loghq', 'statushq', 'mapshq'])

    expect(result[0]).toEqual({
      service: 'bughq',
      label: 'BugHQ',
      meters: [],
      unavailable: 'The read key was refused. Run `buddy hq:connect bughq` to get a new one.',
    })
    expect(result[1]).toEqual({
      service: 'loghq',
      label: 'LogHQ',
      meters: [],
      unavailable: 'The service could not be reached.',
    })
    expect(result[2]).toEqual({
      service: 'statushq',
      label: 'StatusHQ',
      meters: [],
      unavailable: 'No usage meters reported yet.',
    })
    expect(result[3]!.label).toBe('MapsHQ')
    expect(result[3]!.unavailable).toBeUndefined()
    expect(result[3]!.meters).toHaveLength(1)

    // No read key may leak into any serialized dashboard payload.
    expect(JSON.stringify(result)).not.toContain(secretReadKey)
    expect(JSON.stringify(result)).not.toContain('bughq_read_rejected')
  })

  test('rejects unsafe upgradeUrl schemes even when usage exceeds 80%', async () => {
    expect(safeUpgradeUrl('https://mapshq.org/billing')).toBe('https://mapshq.org/billing')
    expect(safeUpgradeUrl('http://localhost:3000/pricing')).toBe('http://localhost:3000/pricing')
    expect(safeUpgradeUrl('javascript:alert(1)')).toBeUndefined()
    expect(safeUpgradeUrl('data:text/html,<script>alert(1)</script>')).toBeUndefined()
    expect(safeUpgradeUrl('http://mapshq.org/billing')).toBeUndefined()
    expect(safeUpgradeUrl('')).toBeUndefined()

    const result = await readConnectedHqUsage({
      services: {
        mapshq: { url: 'https://mapshq.test', readKey: 'mk_read_1' },
      },
      fetch: async () => new Response(JSON.stringify([
        { meter: 'geocodes', used: 90, limit: 100, period: '2026-12', state: 'warn', upgradeUrl: 'javascript:alert(1)' },
      ]), { status: 200 }),
    })

    expect(result[0]!.meters[0]!.percent).toBe(90)
    expect(result[0]!.meters[0]!.upgradeUrl).toBeUndefined()
  })

  test('formats distinct unavailable reasons for 404, 5xx, timeout, and bad_response', () => {
    expect(describeHqUsageUnavailable({ ok: false, unavailable: true, service: 'mapshq', reason: 'http', status: 404, message: 'Not Found' }))
      .toBe('Usage reporting is not available from this service yet.')
    expect(describeHqUsageUnavailable({ ok: false, unavailable: true, service: 'mapshq', reason: 'http', status: 503, message: 'Service Unavailable' }))
      .toBe('The service answered HTTP 503.')
    expect(describeHqUsageUnavailable({ ok: false, unavailable: true, service: 'bughq', reason: 'timeout', message: 'timeout' }))
      .toBe('The service did not answer in time.')
    expect(describeHqUsageUnavailable({ ok: false, unavailable: true, service: 'loghq', reason: 'bad_response', message: 'bad' }))
      .toBe('The service answered with an unexpected usage payload.')
  })
})

describe('Dashboard Health action and component wiring (stacksjs/stacks#3746)', () => {
  const actionSource = dashboardSource(resolve('storage/framework/defaults/app/Actions/Dashboard/DashboardHealthAction.ts'), 'utf8')
  const viewSource = dashboardSource(resolve('storage/framework/defaults/resources/components/Dashboard/Infrastructure/HealthDashboard.stx'), 'utf8')

  test('DashboardHealthAction loads connected HQ usage alongside native health probes', () => {
    expect(actionSource).toContain("import { readConnectedHqUsage } from './hq-usage'")
    expect(actionSource).toContain('readConnectedHqUsage()')
    expect(actionSource).toContain('hqServices,')
  })

  test('HealthDashboard hides the HQ section when nothing is connected and renders usage, errors, and upgrade links when present', () => {
    expect(viewSource).toContain('const hqServices = state<HqServiceUsage[]>([])')
    expect(viewSource).toContain('<section :if="hqServices().length > 0" aria-labelledby="hq-services-heading">')
    expect(viewSource).toContain(':for="service in hqServices()"')
    expect(viewSource).toContain('{{ service.label }}')
    expect(viewSource).toContain(':if="service.unavailable"')
    expect(viewSource).toContain('{{ service.unavailable }}')
    expect(viewSource).toContain(':for="meter in service.meters"')
    expect(viewSource).toContain('{{ formatAllowance(meter) }}')
    expect(viewSource).toContain(':if="meter.upgradeUrl"')
    expect(viewSource).toContain(':href="meter.upgradeUrl"')
    expect(viewSource).toContain('rel="noopener noreferrer"')
    expect(viewSource).toContain('Raise limit')
    expect(viewSource).not.toMatch(/[\u2013\u2014]/)
    expect(viewSource).not.toMatch(/\b(?:window|document)\./)
  })
})
