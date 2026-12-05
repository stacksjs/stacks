import { afterEach, describe, expect, it } from 'bun:test'
import { handleDebugbarRequest, isDebugbarPath, PULSE_PREFIX, TELESCOPE_PREFIX } from '../src/endpoints'
import { createPulseRecorder, Pulse } from '../src/pulse'
import { debugbarToken } from '../src/runtime'
import { isExcludedPath } from '../src/state'
import { recordJobExecution } from '../src/telescope'
import { createViewsDebugbar } from '../src/views'
import { bootLocal, LOCAL, PRODUCTION, teardown, temporaryDirectory } from './helpers'

afterEach(() => {
  Pulse.reset()
  teardown()
})

describe('isDebugbarPath and isExcludedPath for Telescope & Pulse', () => {
  it('recognizes /__telescope, /__telescope/*, /__pulse, /__pulse/snapshot, and /__debugbar/*', () => {
    expect(isDebugbarPath(TELESCOPE_PREFIX)).toBe(true)
    expect(isDebugbarPath('/__telescope/')).toBe(true)
    expect(isDebugbarPath('/__telescope/entries')).toBe(true)
    expect(isDebugbarPath('/__telescope/prune')).toBe(true)
    expect(isDebugbarPath(PULSE_PREFIX)).toBe(true)
    expect(isDebugbarPath('/__pulse/')).toBe(true)
    expect(isDebugbarPath('/__pulse/snapshot')).toBe(true)
    expect(isDebugbarPath('/__debugbar/requests')).toBe(true)

    expect(isDebugbarPath('/telescope')).toBe(false)
    expect(isDebugbarPath('/pulse')).toBe(false)
    expect(isDebugbarPath('/__pulse-other')).toBe(false)
    expect(isDebugbarPath('/__telescope-other')).toBe(false)
    expect(isDebugbarPath('/api/users')).toBe(false)
  })

  it('excludes /__telescope and /__pulse paths from debugbar request collection', () => {
    expect(isExcludedPath('/__telescope', [])).toBe(true)
    expect(isExcludedPath('/__telescope/entries', [])).toBe(true)
    expect(isExcludedPath('/__pulse', [])).toBe(true)
    expect(isExcludedPath('/__pulse/snapshot', [])).toBe(true)
  })
})

describe('/__telescope routes', () => {
  it('renders Telescope HTML dashboard and serves filtered JSON entries', async () => {
    const runtime = bootLocal('views')

    await recordJobExecution({
      name: 'SendInvoiceJob',
      queue: 'billing',
      durationMs: 42,
      status: 'ok',
      tags: ['billing'],
      storageDir: runtime.store.directory,
    })

    const htmlRes = await handleDebugbarRequest(
      new Request('http://localhost:3000/__telescope?type=job'),
      runtime,
      { peer: '127.0.0.1' },
    )
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get('content-type')).toContain('text/html')
    expect(htmlRes.headers.get('cache-control')).toBe('no-store')
    const html = await htmlRes.text()
    expect(html).toContain('SendInvoiceJob')
    expect(html).toContain('/__telescope')

    const entriesRes = await handleDebugbarRequest(
      new Request('http://localhost:3000/__telescope/entries?type=job&tag=billing'),
      runtime,
      { peer: '127.0.0.1' },
    )
    expect(entriesRes.status).toBe(200)
    const body = await entriesRes.json() as { entries: Array<{ id: string }>, total: number }
    expect(body.total).toBe(1)
    expect(body.entries).toHaveLength(1)
  })

  it('enforces mutation token on POST /__telescope/prune', async () => {
    const runtime = bootLocal('views')

    const denied = await handleDebugbarRequest(
      new Request('http://localhost:3000/__telescope/prune', { method: 'POST' }),
      runtime,
      { peer: '127.0.0.1' },
    )
    expect(denied.status).toBe(403)

    const allowed = await handleDebugbarRequest(
      new Request('http://localhost:3000/__telescope/prune', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-debugbar-token': debugbarToken(runtime),
          'origin': 'http://localhost:3000',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ keepLatest: 0 }),
      }),
      runtime,
      { peer: '127.0.0.1' },
    )
    expect(allowed.status).toBe(200)
  })

  it('refuses remote clients on /__telescope and returns 404 when runtime is disabled', async () => {
    const runtime = bootLocal('views')

    const remote = await handleDebugbarRequest(
      new Request('http://localhost:3000/__telescope'),
      runtime,
      { peer: '203.0.113.42' },
    )
    expect(remote.status).toBe(403)

    const disabled = await handleDebugbarRequest(
      new Request('http://localhost:3000/__telescope'),
      undefined,
      { peer: '127.0.0.1' },
    )
    expect(disabled.status).toBe(404)
  })
})

describe('/__pulse and /__pulse/snapshot routes', () => {
  it('renders Pulse HTML dashboard at /__pulse and returns JSON snapshot at /__pulse/snapshot', async () => {
    const runtime = bootLocal('views')
    const recorder = createPulseRecorder({ slowRequestMs: 100, slowQueryMs: 50 })
    recorder.recordRequest({ method: 'GET', path: '/api/reports', status: 200, durationMs: 250, userId: 'u_7' })
    recorder.recordQuery({ sql: 'SELECT * FROM orders WHERE total > 500', durationMs: 120 })
    recorder.recordCache({ key: 'dashboard:stats', hit: true })

    const htmlRes = await handleDebugbarRequest(
      new Request('http://localhost:3000/__pulse'),
      runtime,
      { peer: '127.0.0.1', pulse: recorder },
    )
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get('content-type')).toContain('text/html')
    expect(htmlRes.headers.get('cache-control')).toBe('no-store')
    const html = await htmlRes.text()
    expect(html).toContain('Pulse')
    expect(html).toContain('/api/reports')

    const snapRes = await handleDebugbarRequest(
      new Request('http://localhost:3000/__pulse/snapshot'),
      runtime,
      { peer: '127.0.0.1', pulse: recorder },
    )
    expect(snapRes.status).toBe(200)
    expect(snapRes.headers.get('content-type')).toContain('application/json')
    const snap = await snapRes.json() as {
      slowRequests: Array<{ path: string }>
      slowQueries: Array<{ durationMs: number }>
      cacheStats: { hits: number }
    }
    expect(snap.slowRequests[0]?.path).toBe('/api/reports')
    expect(snap.slowQueries[0]?.durationMs).toBe(120)
    expect(snap.cacheStats.hits).toBe(1)
  })

  it('enforces local/auth guard and returns 404 in production (no runtime)', async () => {
    const runtime = bootLocal('views')

    expect((await handleDebugbarRequest(
      new Request('http://localhost:3000/__pulse'),
      runtime,
      { peer: '192.168.1.50' },
    )).status).toBe(403)

    expect((await handleDebugbarRequest(
      new Request('http://localhost:3000/__pulse/snapshot'),
      runtime,
      { peer: null },
    )).status).toBe(403)

    expect((await handleDebugbarRequest(
      new Request('http://localhost:3000/__pulse'),
      undefined,
      { peer: '127.0.0.1' },
    )).status).toBe(404)

    teardown()
    expect(createViewsDebugbar({ ...PRODUCTION, config: { enabled: true } })).toBeUndefined()
  })

  it('answers /__telescope, /__pulse, and /__pulse/snapshot via createViewsDebugbar().onRequest', async () => {
    const views = createViewsDebugbar({
      ...LOCAL,
      config: { storage: { path: temporaryDirectory() } },
      clientAddress: () => '127.0.0.1',
    })!
    expect(views).toBeDefined()

    Pulse.recordCache({ key: 'homepage', hit: true })

    const telescopeRes = await views.onRequest(new Request('http://localhost:3000/__telescope'))
    expect(telescopeRes?.status).toBe(200)
    expect(telescopeRes?.headers.get('content-type')).toContain('text/html')

    const pulseRes = await views.onRequest(new Request('http://localhost:3000/__pulse'))
    expect(pulseRes?.status).toBe(200)
    expect(pulseRes?.headers.get('content-type')).toContain('text/html')

    const snapRes = await views.onRequest(new Request('http://localhost:3000/__pulse/snapshot'))
    expect(snapRes?.status).toBe(200)
    const snap = await snapRes!.json() as { cacheStats: { hits: number } }
    expect(snap.cacheStats.hits).toBeGreaterThanOrEqual(1)
  })
})
