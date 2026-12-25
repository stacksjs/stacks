import type { HqClientOptions } from '../src/client'
import { describe, expect, test } from 'bun:test'
import { createHqClient, resolveMapsHqApiUrl, resolveMapsHqUrl } from '../src/client'
import { confirmationCode, createHqService } from '../src/service'
import { createMemoryHqAdapter } from '../src/testing'

const services: HqClientOptions['services'] = {
  bughq: { url: 'https://bughq.test/', readKey: 'bughq_read_abc', project: 'p 1' },
  loghq: { url: 'https://loghq.test', readKey: 'loghq_read_abc', project: 'p2' },
}

function respond(body: unknown, status = 200) {
  const calls: { url: string, init?: RequestInit }[] = []
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init })
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
  }
  return { fetch, calls }
}

describe('getUsage', () => {
  test('reads MapsHQ usage in the documented shape (stacksjs/stacks#3562)', async () => {
    const adapter = createMemoryHqAdapter({ service: 'mapshq', meters: [{ meter: 'geocodes', used: 120, limit: 1000 }, { meter: 'tiles', used: 5, limit: null }] })
    const service = createHqService(adapter)
    const { code } = await (await service.startConnect(new Request('http://x/api/cli/connect', { method: 'POST' }))).json() as { code: string }
    await service.approveConnect(code, { id: 'u' }, await confirmationCode(code))
    const grant = await (await service.pollConnect(new Request(`http://x/api/cli/connect/${code}`))).json() as { readKey: string }
    const client = createHqClient({
      services: { mapshq: { url: 'https://mapshq.test', readKey: grant.readKey } },
      fetch: async (url, init) => (await service.handle(new Request(url, init)))!,
    })
    expect(await client.getUsage('mapshq')).toMatchObject({
      ok: true,
      data: [
        { meter: 'geocodes', used: 120, limit: 1000, state: 'ok' },
        { meter: 'tiles', used: 5, limit: null },
      ],
    })
  })

  test('reads a real service end to end with its read key', async () => {
    const adapter = createMemoryHqAdapter({ service: 'bughq', meters: [{ meter: 'errors', used: 450, limit: 500 }] })
    const service = createHqService(adapter)
    const { code } = await (await service.startConnect(new Request('http://x/api/cli/connect', { method: 'POST' }))).json() as { code: string }
    await service.approveConnect(code, { id: 'u' }, await confirmationCode(code))
    const grant = await (await service.pollConnect(new Request(`http://x/api/cli/connect/${code}`))).json() as { readKey: string }

    const client = createHqClient({
      services: { bughq: { url: 'https://bughq.test', readKey: grant.readKey } },
      fetch: async (url, init) => (await service.handle(new Request(url, init)))!,
    })
    const result = await client.getUsage('bughq')
    expect(result).toMatchObject({ ok: true, data: [{ meter: 'errors', used: 450, limit: 500, state: 'warn', upgradeUrl: 'https://bughq.test/pricing' }] })

    const wrong = createHqClient({
      services: { bughq: { url: 'https://bughq.test', readKey: 'nope' } },
      fetch: async (url, init) => (await service.handle(new Request(url, init)))!,
    })
    expect(await wrong.getUsage('bughq')).toMatchObject({ ok: false, unavailable: true, reason: 'unauthorized', status: 401 })
  })

  test('never throws: every failure is a typed unavailable result', async () => {
    const boom = createHqClient({ services, fetch: async () => { throw new TypeError('fetch failed') } })
    expect(await boom.getUsage('bughq')).toEqual({ ok: false, unavailable: true, service: 'bughq', reason: 'network', message: 'fetch failed' })

    expect(await createHqClient({ services }).getUsage('statushq')).toMatchObject({ ok: false, reason: 'not_configured', service: 'statushq' })
    expect(await createHqClient({ services: { bughq: { url: '', readKey: '' } } }).getUsage('bughq')).toMatchObject({ reason: 'not_configured' })
    expect(await createHqClient({ services, ...respond('upstream down', 502) }).getUsage('bughq')).toMatchObject({ reason: 'http', status: 502 })
    expect(await createHqClient({ services, ...respond('<html>', 200) }).getUsage('bughq')).toMatchObject({ reason: 'bad_response' })
    expect(await createHqClient({ services, ...respond([{ meter: 'errors', used: 'many' }]) }).getUsage('bughq')).toMatchObject({ reason: 'bad_response' })
    // Even options that are not what the types promise.
    expect(await createHqClient({ services: null as never }).getUsage('bughq')).toMatchObject({ ok: false, unavailable: true })
  })

  test('gives up on a service that does not answer in time', async () => {
    const hang = (_url: string, init?: RequestInit): Promise<Response> => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    })
    const result = await createHqClient({ services, fetch: hang, timeoutMs: 10 }).getUsage('loghq')
    expect(result).toMatchObject({ ok: false, reason: 'timeout', service: 'loghq' })
  })

  test('keeps timeout active through response.json() body read (does not clear before body finishes)', async () => {
    const slowBody = async (url: string, init?: RequestInit): Promise<Response> => {
      void url
      return {
        ok: true,
        status: 200,
        body: null,
        json: () => new Promise((resolve, reject) => {
          void resolve
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
        }),
      } as unknown as Response
    }
    const result = await createHqClient({ services, fetch: slowBody, timeoutMs: 20 }).getUsage('bughq')
    expect(result).toMatchObject({ ok: false, reason: 'timeout', service: 'bughq' })
  })

  test('accepts daily and anchored billing periods in usage reports', async () => {
    const { fetch } = respond([
      { meter: 'requests', used: 40, limit: 100, period: '2026-06-15', state: 'ok', upgradeUrl: 'https://mapshq.test/pricing' },
      { meter: 'geocodes', used: 90, limit: 100, period: '2026-06@15', state: 'warn', upgradeUrl: 'https://mapshq.test/pricing' },
    ])
    const client = createHqClient({
      services: { mapshq: { url: 'https://mapshq.test', readKey: 'mk_read_1' } },
      fetch,
    })
    expect(await client.getUsage('mapshq')).toEqual({
      ok: true,
      data: [
        { meter: 'requests', used: 40, limit: 100, period: '2026-06-15', state: 'ok', upgradeUrl: 'https://mapshq.test/pricing' },
        { meter: 'geocodes', used: 90, limit: 100, period: '2026-06@15', state: 'warn', upgradeUrl: 'https://mapshq.test/pricing' },
      ],
    })
  })
})

describe('readers', () => {
  test('logs.list calls LogHQ\'s project log stream and normalises rows', async () => {
    const { fetch, calls } = respond({
      logs: [{ id: 9, level: 'error', message: 'boom', channel: 'app', environment: 'production', release: null, framework: 'stacks', host: 'web-1', timestamp: '2026-03-01T00:00:00.000Z', created_at: '2026-03-01T00:00:01.000Z', trace_id: 't1', request_id: null }],
      nextCursor: '2026-03-01T00:00:00.000Z',
    })
    const result = await createHqClient({ services, fetch }).logs.list({ level: ['error', 'critical'], search: 'boom', limit: 50 })
    expect(calls[0]!.url).toBe('https://loghq.test/api/projects/p2/logs?level=error%2Ccritical&q=boom&limit=50')
    expect(new Headers(calls[0]!.init?.headers).get('authorization')).toBe('Bearer loghq_read_abc')
    expect(result).toEqual({
      ok: true,
      data: {
        logs: [{ id: '9', level: 'error', message: 'boom', channel: 'app', environment: 'production', release: null, framework: 'stacks', host: 'web-1', timestamp: '2026-03-01T00:00:00.000Z', createdAt: '2026-03-01T00:00:01.000Z', traceId: 't1', requestId: null }],
        nextCursor: '2026-03-01T00:00:00.000Z',
      },
    })
  })

  test('issues.list calls BugHQ\'s project issues and normalises rows', async () => {
    const { fetch, calls } = respond({ issues: [{ id: 'i1', title: 'TypeError', culprit: 'app.ts', error_type: 'TypeError', level: 'error', status: 'unresolved', count: '12', first_seen: '2026-03-01', last_seen: '2026-03-02' }] })
    const result = await createHqClient({ services, fetch }).issues.list({ status: 'unresolved' })
    expect(calls[0]!.url).toBe('https://bughq.test/api/projects/p%201/issues?status=unresolved')
    expect(result).toEqual({ ok: true, data: [{ id: 'i1', title: 'TypeError', culprit: 'app.ts', errorType: 'TypeError', level: 'error', status: 'unresolved', count: 12, firstSeen: '2026-03-01', lastSeen: '2026-03-02' }] })
  })

  test('issues.list forwards tag, since, and limit query filters (#3716)', async () => {
    const { fetch, calls } = respond({ issues: [] })
    const client = createHqClient({ services, fetch })

    const single = await client.issues.list({
      status: 'unresolved',
      tag: 'team:42',
      since: '2026-12-01T00:00:00Z',
      limit: 25,
    })
    expect(single).toEqual({ ok: true, data: [] })
    expect(calls[0]!.url).toBe(
      'https://bughq.test/api/projects/p%201/issues?status=unresolved&tag=team%3A42&since=2026-12-01T00%3A00%3A00Z&limit=25',
    )

    const multi = await client.issues.list({ tag: ['team:42', '  ', 'env:prod'] })
    expect(multi).toEqual({ ok: true, data: [] })
    expect(calls[1]!.url).toBe('https://bughq.test/api/projects/p%201/issues?tag=team%3A42&tag=env%3Aprod')
  })

  test('issues.list supports object event tag with sinceDays and tagCount/tagLastSeen (#3716, #3717)', async () => {
    const { fetch, calls } = respond({ issues: [{ id: 'i2', title: 'RangeError', status: 'unresolved', count: 40, last_seen: '2026-03-04', tag_count: '3', tag_last_seen: '2026-03-03' }] })
    const result = await createHqClient({ services, fetch }).issues.list({ tag: { key: 'team', value: 42 }, sinceDays: 30 })
    expect(calls[0]!.url).toBe('https://bughq.test/api/projects/p%201/issues?tag=team%3A42&since=30d')
    expect(result).toMatchObject({ ok: true, data: [{ id: 'i2', count: 40, tagCount: 3, tagLastSeen: '2026-03-03' }] })

    const plain = respond({ issues: [{ id: 'i3', title: 'Error', status: 'unresolved', count: 1 }] })
    const untagged = await createHqClient({ services, fetch: plain.fetch }).issues.list({ sinceDays: 30 })
    expect(plain.calls[0]!.url).toBe('https://bughq.test/api/projects/p%201/issues')
    expect(untagged).toMatchObject({ ok: true, data: [{ id: 'i3' }] })
    expect(untagged.ok && untagged.data[0]!.tagCount).toBeUndefined()
  })

  test('a project reader without a project, or a refused key, is unavailable', async () => {
    const noProject = createHqClient({ services: { loghq: { url: 'https://loghq.test', readKey: 'k' } }, ...respond({ logs: [] }) })
    expect(await noProject.logs.list()).toMatchObject({ ok: false, reason: 'not_configured' })
    // Both services answer 404 for a key that does not open the project.
    expect(await createHqClient({ services, ...respond({ error: 'not found' }, 404) }).issues.list()).toMatchObject({ ok: false, reason: 'http', status: 404 })
    expect(await createHqClient({ services, ...respond({ logs: 'nope' }) }).logs.list()).toMatchObject({ reason: 'bad_response' })
  })

  test('analytics.summary reads AnalyticsHQ site summary with date bounds', async () => {
    const { fetch, calls } = respond({
      pageviews: 1420,
      visitors: 612,
      topPages: [{ path: '/', pageviews: 800 }, { path: '/docs', pageviews: 420 }],
    })
    const client = createHqClient({
      services: { analyticshq: { url: 'https://analyticshq.test/', readKey: 'ahq_read_1', project: 'site-1' } },
      fetch,
    })
    const result = await client.analytics.summary({ from: '2026-12-01', to: '2026-12-04' })
    expect(calls[0]!.url).toBe('https://analyticshq.test/api/v1/sites/site-1/summary?from=2026-12-01&to=2026-12-04')
    expect(new Headers(calls[0]!.init?.headers).get('authorization')).toBe('Bearer ahq_read_1')
    expect(result).toEqual({
      ok: true,
      data: {
        pageviews: 1420,
        visitors: 612,
        topPages: [{ path: '/', pageviews: 800 }, { path: '/docs', pageviews: 420 }],
      },
    })
    expect(await createHqClient({ services: { analyticshq: { url: 'https://analyticshq.test', readKey: 'k' } }, fetch }).analytics.summary())
      .toMatchObject({ ok: false, reason: 'not_configured' })
    expect(await createHqClient({ services: { analyticshq: { url: 'https://analyticshq.test', readKey: 'k', project: 's' } }, ...respond({ pageviews: 'many' }) }).analytics.summary())
      .toMatchObject({ ok: false, reason: 'bad_response' })
  })

  test('uptime.monitors reads StatusHQ monitors and normalises snake_case fields', async () => {
    const { fetch, calls } = respond({
      monitors: [
        { id: 92, name: 'Stacks routes', url: 'https://stacksjs.com', status: 'up', uptime_percent: 99.98, last_checked_at: '2026-12-04T12:00:00Z' },
        { id: '93', name: 'Cron heartbeat', url: null, status: 'paused', uptimePercent: null, lastCheckedAt: null },
        { id: '94', name: 'Some routes', url: null, status: 'down', rawStatus: 'degraded', uptimePercent: 90, lastCheckedAt: null },
        { id: '95', name: 'Every route', url: null, status: 'down', rawStatus: 'down', uptimePercent: 0, lastCheckedAt: null },
      ],
    })
    const client = createHqClient({
      services: { statushq: { url: 'https://statushq.test', readKey: 'shq_read_1' } },
      fetch,
    })
    const result = await client.uptime.monitors()
    expect(calls[0]!.url).toBe('https://statushq.test/api/v1/monitors')
    expect(result).toEqual({
      ok: true,
      data: [
        { id: '92', name: 'Stacks routes', url: 'https://stacksjs.com', status: 'up', degraded: false, uptimePercent: 99.98, lastCheckedAt: '2026-12-04T12:00:00Z' },
        { id: '93', name: 'Cron heartbeat', url: null, status: 'paused', degraded: false, uptimePercent: null, lastCheckedAt: null },
        { id: '94', name: 'Some routes', url: null, status: 'down', degraded: true, uptimePercent: 90, lastCheckedAt: null },
        { id: '95', name: 'Every route', url: null, status: 'down', degraded: false, uptimePercent: 0, lastCheckedAt: null },
      ],
    })
    expect(await createHqClient({ services: { statushq: { url: 'https://statushq.test', readKey: 'k' } }, ...respond({ monitors: [{ id: 1, name: 'x', status: 'bogus' }] }) }).uptime.monitors())
      .toMatchObject({ ok: false, reason: 'bad_response' })
  })

  test('comms.summary reads CommsHQ delivery and contact counts', async () => {
    const { fetch, calls } = respond({ sent: 1200, delivered: 1185, bounced: 4, contacts: 350 })
    const client = createHqClient({
      services: { commshq: { url: 'https://commshq.test', readKey: 'chq_read_1' } },
      fetch,
    })
    const result = await client.comms.summary()
    expect(calls[0]!.url).toBe('https://commshq.test/api/v1/summary')
    expect(result).toEqual({ ok: true, data: { sent: 1200, delivered: 1185, bounced: 4, contacts: 350 } })
    expect(await createHqClient({ services: { commshq: { url: 'https://commshq.test', readKey: 'k' } }, ...respond({ sent: -1, delivered: 0, bounced: 0, contacts: 0 }) }).comms.summary())
      .toMatchObject({ ok: false, reason: 'bad_response' })
  })

  test('maps.summary & maps.usage keep MAPSHQ_URL for the dashboard and resolveMapsHqApiUrl for MAPSHQ_API_URL', async () => {
    // Dashboard/service URL reads MAPSHQ_URL only and defaults to https://mapshq.org.
    expect(resolveMapsHqUrl('https://custom.maps.test/', { MAPSHQ_URL: 'https://env.maps.test', MAPSHQ_API_URL: 'https://api.maps.test' }))
      .toBe('https://custom.maps.test')
    expect(resolveMapsHqUrl(undefined, { MAPSHQ_URL: 'https://env.maps.test/', MAPSHQ_API_URL: 'https://api.maps.test' }))
      .toBe('https://env.maps.test')
    expect(resolveMapsHqUrl(undefined, { MAPSHQ_API_URL: 'https://api.maps.test/' }))
      .toBe('https://mapshq.org')
    expect(resolveMapsHqUrl(undefined, {}))
      .toBe('https://mapshq.org')

    // API URL for ts-maps reads MAPSHQ_API_URL only and defaults to https://api.mapshq.org.
    expect(resolveMapsHqApiUrl('https://custom-api.maps.test/', { MAPSHQ_URL: 'https://env.maps.test', MAPSHQ_API_URL: 'https://api.maps.test' }))
      .toBe('https://custom-api.maps.test')
    expect(resolveMapsHqApiUrl(undefined, { MAPSHQ_URL: 'https://env.maps.test/', MAPSHQ_API_URL: 'https://api.maps.test/' }))
      .toBe('https://api.maps.test')
    expect(resolveMapsHqApiUrl(undefined, { MAPSHQ_URL: 'https://env.maps.test/' }))
      .toBe('https://api.mapshq.org')
    expect(resolveMapsHqApiUrl(undefined, {}))
      .toBe('https://api.mapshq.org')

    const { fetch, calls } = respond({ geocodes: 240, reverse_geocodes: 60, suggestions: 100, tiles: 500 })
    const client = createHqClient({
      services: { mapshq: { url: 'https://mapshq.test', readKey: 'mhq_read_1', project: 'proj-9' } },
      fetch,
    })
    const summary = await client.maps.summary({ from: '2026-06-01', to: '2026-06-30' })
    expect(calls[0]!.url).toBe('https://mapshq.test/api/v1/projects/proj-9/summary?from=2026-06-01&to=2026-06-30')
    expect(summary).toEqual({
      ok: true,
      data: { geocodes: 240, reverseGeocodes: 60, suggestions: 100, tiles: 500, requests: 900 },
    })

    // Falls back to MAPSHQ_URL (not MAPSHQ_API_URL) when config.url is omitted/empty.
    const prevUrl = process.env.MAPSHQ_URL
    const prevApiUrl = process.env.MAPSHQ_API_URL
    try {
      process.env.MAPSHQ_URL = 'https://dashboard.mapshq.test/'
      process.env.MAPSHQ_API_URL = 'https://api.mapshq.test/'
      const envMock = respond([{ meter: 'geocodes', used: 10, limit: 100, period: '2026-06-15', state: 'ok', upgradeUrl: 'https://mapshq.test/billing' }])
      const envClient = createHqClient({
        services: { mapshq: { url: '', readKey: 'mhq_read_2' } },
        fetch: envMock.fetch,
      })
      const usage = await envClient.maps.usage()
      expect(usage.ok).toBe(true)
      expect(envMock.calls[0]!.url).toBe('https://dashboard.mapshq.test/api/v1/usage')

      // With only MAPSHQ_API_URL set and no config.url or MAPSHQ_URL, the HQ dashboard client does not hijack MAPSHQ_API_URL.
      delete process.env.MAPSHQ_URL
      const apiOnlyClient = createHqClient({
        services: { mapshq: { url: '', readKey: 'mhq_read_2' } },
        fetch: envMock.fetch,
      })
      expect(await apiOnlyClient.maps.usage()).toMatchObject({ ok: false, reason: 'not_configured' })
    }
    finally {
      if (prevUrl === undefined) delete process.env.MAPSHQ_URL
      else process.env.MAPSHQ_URL = prevUrl
      if (prevApiUrl === undefined) delete process.env.MAPSHQ_API_URL
      else process.env.MAPSHQ_API_URL = prevApiUrl
    }
  })
})

test('invalid usage counts fail the report instead of reaching dashboards', async () => {
  const valid = { meter: 'errors', used: 2, limit: 10, period: '2026-02', state: 'ok', upgradeUrl: 'https://bughq.test/pricing' }
  for (const invalid of [{ used: -1 }, { limit: -1 }, { used: 0.5 }, { limit: Number.MAX_SAFE_INTEGER + 1 }, { meter: ' ' }]) {
    const client = createHqClient({ services, ...respond([valid, { ...valid, ...invalid }]) })
    expect(await client.getUsage('bughq')).toMatchObject({ ok: false, reason: 'bad_response' })
  }
})
