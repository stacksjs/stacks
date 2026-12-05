import { describe, expect, it } from 'bun:test'
import {
  CacheCheck,
  CustomCheck,
  DatabaseCheck,
  DebugModeCheck,
  DiskSpaceCheck,
  EnvironmentCheck,
  MemoryCheck,
  PingCheck,
  QueueCheck,
  ScheduleCheck,
} from '../src/checks'
import { createHealthResponse, createUpResponse } from '../src/http'
import { createHealthRegistry } from '../src/registry'
import { HealthResult } from '../src/types'

describe('@stacksjs/health Round 2 hardening', () => {
  it('fails closed on NaN, negative, or invalid Date telemetry in Queue, Schedule, DiskSpace, and Memory checks', async () => {
    const badQueue = await QueueCheck.new({ getStats: () => ({ failed: Number.NaN, pending: 0 }) }).run()
    expect(badQueue.status).toBe('failed')

    const negQueue = await QueueCheck.new({ getStats: () => ({ failed: -1, pending: 0 }) }).run()
    expect(negQueue.status).toBe('failed')

    const badScheduleDate = await ScheduleCheck.new({ getLastHeartbeat: () => new Date('invalid') }).run()
    expect(badScheduleDate.status).toBe('failed')
    expect(badScheduleDate.shortSummary).toContain('invalid heartbeat')

    const badScheduleNaN = await ScheduleCheck.new({ getLastHeartbeat: () => Number.NaN }).run()
    expect(badScheduleNaN.status).toBe('failed')

    const badDisk = await DiskSpaceCheck.new({ getDiskUsage: () => ({ usedPercent: Number.NaN }) }).run()
    expect(badDisk.status).toBe('failed')

    const negDisk = await DiskSpaceCheck.new({ getDiskUsage: () => ({ usedPercent: -5 }) }).run()
    expect(negDisk.status).toBe('failed')

    const badMem = MemoryCheck.new({ getMemoryUsage: () => ({ rss: Number.NaN, heapUsed: 0 }) }).run()
    expect(badMem.status).toBe('failed')

    const negMem = MemoryCheck.new({ metric: 'heapUsed', getMemoryUsage: () => ({ rss: 100, heapUsed: -1 }) }).run()
    expect(negMem.status).toBe('failed')
  })

  it('exercises exact warning/failure thresholds across Cache, Database, Environment, DebugMode, Ping, and Custom checks', async () => {
    // Cache read/write mismatch fails cleanly
    const mismatchCache = await CacheCheck.new({
      store: {
        set: () => {},
        get: () => 'corrupted',
        del: () => {},
      },
    }).run()
    expect(mismatchCache.status).toBe('failed')
    expect(mismatchCache.shortSummary).toContain('mismatch')

    // Database check wraps thrown errors into failed result
    const failDb = await DatabaseCheck.new({ check: () => { throw new Error('ECONNREFUSED') } }).run()
    expect(failDb.status).toBe('failed')
    expect(failDb.shortSummary).toContain('ECONNREFUSED')

    // Environment & DebugMode checks
    expect(EnvironmentCheck.new({ expected: 'production', getEnv: () => 'staging' }).run().status).toBe('failed')
    expect(EnvironmentCheck.new({ expected: 'production', getEnv: () => 'production' }).run().status).toBe('ok')
    expect(DebugModeCheck.new({ isDebug: () => true, getEnv: () => 'production', severity: 'warning' }).run().status).toBe('warning')
    expect(DebugModeCheck.new({ isDebug: () => true, getEnv: () => 'local', alwaysEnforce: false }).run().status).toBe('ok')
    expect(DebugModeCheck.new({ isDebug: () => true, getEnv: () => 'local', alwaysEnforce: true }).run().status).toBe('failed')

    // PingCheck expectedStatus array & unexpected status & abort timeout
    const okPing = await PingCheck.new({
      url: 'https://status.example.test/health',
      expectedStatus: [200, 204],
      fetcher: (async () => new Response(null, { status: 204 })) as typeof fetch,
    }).run()
    expect(okPing.status).toBe('ok')

    const failPing = await PingCheck.new({
      url: 'https://status.example.test/health',
      expectedStatus: 200,
      fetcher: (async () => new Response('down', { status: 503 })) as typeof fetch,
    }).run()
    expect(failPing.status).toBe('failed')

    // CustomCheck boolean conversion
    expect((await CustomCheck.new('flag', () => false).run()).status).toBe('failed')
    expect((await CustomCheck.new('flag', () => true).run()).status).toBe('ok')
  })

  it('isolates failing status-change listeners, filters via only, and deduplicates unchanged transitions', async () => {
    const registry = createHealthRegistry()
    let dbState: 'ok' | 'warning' | 'failed' = 'ok'

    registry.checks([
      CustomCheck.new('db', () => dbState === 'ok' ? HealthResult.ok('ok') : dbState === 'warning' ? HealthResult.warning('slow') : HealthResult.failed('down')),
      CustomCheck.new('cache', () => HealthResult.ok('ok')),
    ])

    const seenTransitions: Array<string> = []
    registry.onStatusChange(() => { throw new Error('listener crash must not break health run') })
    const unsubscribe = registry.onStatusChange((ev) => {
      seenTransitions.push(`${ev.previousStatus ?? 'null'}->${ev.currentStatus}:${ev.changedChecks.map(c => c.name).join(',')}`)
    })

    // First run fires transition null -> ok
    await registry.run()
    // Second identical run fires NO transition
    await registry.run()
    // Degraded run fires ok -> warning
    dbState = 'warning'
    const warnReport = await registry.run()
    expect(warnReport.ok).toBe(true)
    expect(warnReport.status).toBe('warning')

    // Filter with `only` runs only requested check and does NOT overwrite lastOverallStatus
    const cacheOnly = await registry.run({ only: ['cache'] })
    expect(cacheOnly.checks).toHaveLength(1)
    expect(cacheOnly.checks[0]?.name).toBe('cache')

    unsubscribe()
    dbState = 'failed'
    await registry.run()
    expect(seenTransitions).toEqual([
      'null->ok:db,cache',
      'ok->warning:db',
    ])
  })

  it('escapes HTML XSS in createHealthResponse, negotiates Accept headers, returns 503 on failed, and formats createUpResponse', async () => {
    const report = {
      ok: false,
      status: 'failed' as const,
      timestamp: '2026-06-01T00:00:00Z',
      durationMs: 12,
      checks: [{
        name: 'xss',
        label: '<script>alert(1)</script>',
        status: 'failed' as const,
        shortSummary: '"><img src=x onerror=alert(2)>',
        durationMs: 12,
        checkedAt: '2026-06-01T00:00:00Z',
      }],
    }

    const htmlRes = createHealthResponse(report, {
      format: 'auto',
      request: new Request('https://app.example.test/health', { headers: { Accept: 'text/html' } }),
    })
    expect(htmlRes.status).toBe(503)
    expect(htmlRes.headers.get('content-type')).toContain('text/html')
    expect(htmlRes.headers.get('cache-control')).toContain('no-store')
    const html = await htmlRes.text()
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<img src=x')

    // Accept header containing both text/html and application/json prefers JSON
    const jsonRes = createHealthResponse({ ...report, ok: true, status: 'warning' }, {
      format: 'auto',
      request: new Request('https://app.example.test/health', { headers: { Accept: 'text/html, application/json' } }),
    })
    expect(jsonRes.status).toBe(200)
    expect(jsonRes.headers.get('content-type')).toContain('application/json')

    const up = createUpResponse({ app: 'stacks', version: '2.0.0' })
    expect(up.status).toBe(200)
    expect(await up.json()).toMatchObject({ ok: true, status: 'up', app: 'stacks', version: '2.0.0' })
  })
})
