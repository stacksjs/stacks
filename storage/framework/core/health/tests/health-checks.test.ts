import type { HealthStatusChangeEvent } from '../src'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  CacheCheck,
  countJobRows,
  createHealthRegistry,
  createHealthResponse,
  createUpResponse,
  CustomCheck,
  DatabaseCheck,
  DebugModeCheck,
  DiskSpaceCheck,
  EnvironmentCheck,
  Health,
  HealthResult,
  MemoryCheck,
  PingCheck,
  QueueCheck,
  recordScheduleHeartbeat,
  resetScheduleHeartbeat,
  ScheduleCheck,
} from '../src'

afterEach(() => {
  Health.clear()
  resetScheduleHeartbeat()
})

describe('Health registry & runner', () => {
  test('a replaced check cannot supply or overwrite the new health report', async () => {
    const registry = createHealthRegistry({ cacheTtlMs: 60_000 })
    const transitions: string[] = []
    registry.onStatusChange((event) => { transitions.push(event.currentStatus) })
    registry.register(CustomCheck.new('db', () => true))
    const old = registry.run()
    registry.register(CustomCheck.new('db', () => false))
    expect((await registry.run()).status).toBe('failed')
    expect((await old).status).toBe('ok')
    expect((await registry.run()).status).toBe('failed')
    expect(transitions).toEqual(['failed'])
  })

  test('fresh runs supersede cached reports even with caching disabled for that call', async () => {
    let healthy = true
    const registry = createHealthRegistry({ cacheTtlMs: 60_000 })
    registry.register(CustomCheck.new('db', () => healthy))
    expect((await registry.run()).ok).toBe(true)
    healthy = false
    expect((await registry.run({ fresh: true, cacheTtlMs: 0 })).ok).toBe(false)
    expect((await registry.run()).ok).toBe(false)
  })

  test('a malformed check status cannot produce a healthy response', async () => {
    const registry = createHealthRegistry()
    registry.register({ name: 'broken', run: () => JSON.parse('{"status":"down"}') })
    const report = await registry.run()
    expect(createHealthResponse(report).status).toBe(503)
    expect(report.checks[0]?.status).toBe('failed')
  })

  test('coalesces and caches only probes using the same timeout budget', async () => {
    const registry = createHealthRegistry({ cacheTtlMs: 60_000 })
    registry.register({
      name: 'db',
      run: context => context?.timeoutMs === 10 ? HealthResult.failed('Budget too short') : HealthResult.ok(),
    })
    const [fast, slow] = await Promise.all([registry.run({ timeoutMs: 10 }), registry.run()])
    expect(fast.ok).toBe(false)
    expect(slow.ok).toBe(true)
    expect((await registry.run({ timeoutMs: 10 })).ok).toBe(false)
  })

  test('an older timeout budget cannot announce recovery after a newer failed probe', async () => {
    const registry = createHealthRegistry({ cacheTtlMs: 60_000 })
    const slow = Promise.withResolvers<void>()
    registry.register({
      name: 'db',
      async run(context) {
        if (context?.timeoutMs === 100) return HealthResult.failed('Offline')
        await slow.promise
        return HealthResult.ok()
      },
    })
    const transitions: HealthStatusChangeEvent[] = []
    registry.onStatusChange((event) => { transitions.push(event) })
    const older = registry.run({ timeoutMs: 5000 })
    expect((await registry.run({ timeoutMs: 100 })).status).toBe('failed')
    slow.resolve()
    expect((await older).status).toBe('ok')
    expect((await registry.run({ timeoutMs: 5000 })).status).toBe('ok')
    expect(transitions.map(event => event.currentStatus)).toEqual(['failed'])
    await registry.run({ fresh: true })
    expect(transitions[1]).toMatchObject({ previousStatus: 'failed', currentStatus: 'ok' })
  })

  test('overlapping subsets publish only checks without a newer result', async () => {
    const registry = createHealthRegistry()
    const slow = Promise.withResolvers<void>()
    registry.register(CustomCheck.new('cache', async () => {
      await slow.promise
      return true
    }))
    let attempts = 0
    registry.register(CustomCheck.new('db', () => ++attempts === 1))
    const transitions: string[][] = []
    registry.onStatusChange((event) => { transitions.push(event.changedChecks.map(change => change.name)) })
    const older = registry.run({ only: ['cache', 'db'] })
    await registry.run({ only: ['db'] })
    slow.resolve()
    expect((await older).status).toBe('ok')
    expect(transitions).toEqual([['db'], ['cache']])
  })

  test('a check named * cannot populate the full registry cache', async () => {
    const registry = createHealthRegistry({ cacheTtlMs: 60_000 })
    registry.checks([CustomCheck.new('*', () => true), CustomCheck.new('db', () => false)])
    expect((await registry.run({ only: ['*'] })).ok).toBe(true)
    expect((await registry.run()).ok).toBe(false)
  })

  test('registers checks, runs them concurrently, and computes ok/warning/failed overall status', async () => {
    const registry = createHealthRegistry()
    registry.checks([
      CustomCheck.new('db', () => HealthResult.ok('Connected')),
      CustomCheck.new('cache', () => true),
    ])

    const okReport = await registry.run()
    expect(okReport.ok).toBe(true)
    expect(okReport.status).toBe('ok')
    expect(okReport.checks).toHaveLength(2)
    expect(typeof okReport.timestamp).toBe('string')
    expect(okReport.durationMs).toBeGreaterThanOrEqual(0)

    registry.register(CustomCheck.new('disk', () => HealthResult.warning('82% used')))
    const warnReport = await registry.run()
    expect(warnReport.ok).toBe(true)
    expect(warnReport.status).toBe('warning')

    registry.register(CustomCheck.new('queue', () => HealthResult.failed('25 failed jobs')))
    const failReport = await registry.run()
    expect(failReport.ok).toBe(false)
    expect(failReport.status).toBe('failed')

    // `only` filters executed checks
    const partial = await registry.run({ only: ['db'] })
    expect(partial.checks).toHaveLength(1)
    expect(partial.checks[0]!.name).toBe('db')
    expect(partial.status).toBe('ok')
  })

  test('isolates thrown errors and enforces per-check timeoutMs', async () => {
    const registry = createHealthRegistry()
    registry.checks([
      CustomCheck.new('throws', () => {
        throw new Error('boom')
      }),
      CustomCheck.new('slow', async () => {
        await Bun.sleep(150)
        return true
      }),
      CustomCheck.new('healthy', () => true),
    ])

    const report = await registry.run({ timeoutMs: 30 })
    expect(report.ok).toBe(false)
    expect(report.status).toBe('failed')

    const throwsRes = report.checks.find(c => c.name === 'throws')!
    expect(throwsRes.status).toBe('failed')
    expect(throwsRes.shortSummary).toContain('boom')

    const slowRes = report.checks.find(c => c.name === 'slow')!
    expect(slowRes.status).toBe('failed')
    expect(slowRes.shortSummary).toMatch(/timed out/i)

    const healthyRes = report.checks.find(c => c.name === 'healthy')!
    expect(healthyRes.status).toBe('ok')
  })

  test('fires onStatusChange only when status transitions and supports unsubscribe', async () => {
    let failing = false
    const events: HealthStatusChangeEvent[] = []
    Health.checks([CustomCheck.new('api', () => !failing)])
    const unsubscribe = Health.onStatusChange(event => { events.push(event) })

    // Run 1: null -> ok
    await Health.run()
    // Run 2: ok -> ok (no change -> no event)
    await Health.run()
    // Run 3: ok -> failed
    failing = true
    await Health.run()

    expect(events).toHaveLength(2)
    expect(events[0]!.previousStatus).toBeNull()
    expect(events[0]!.currentStatus).toBe('ok')
    expect(events[1]!.previousStatus).toBe('ok')
    expect(events[1]!.currentStatus).toBe('failed')
    expect(events[1]!.changedChecks[0]!.name).toBe('api')

    unsubscribe()
    failing = false
    await Health.run()
    expect(events).toHaveLength(2)
  })
})

describe('Built-in health checks', () => {
  test('DatabaseCheck probes connectivity and reports errors cleanly', async () => {
    const ok = await DatabaseCheck.new({ check: async () => [{ 1: 1 }] }).run()
    expect(ok.status).toBe('ok')

    const disconnected = await DatabaseCheck.new({ check: () => false }).run()
    expect(disconnected.status).toBe('failed')

    const failed = await DatabaseCheck.new({
      check: async () => { throw new Error('ECONNREFUSED') },
    }).run()
    expect(failed.status).toBe('failed')
    expect(failed.shortSummary).toContain('ECONNREFUSED')
  })

  test('CacheCheck runs write/read/delete probe and detects mismatches', async () => {
    const map = new Map<string, string>()
    const ok = await CacheCheck.new({
      store: {
        set: (k, v) => { map.set(k, v) },
        get: k => map.get(k),
        delete: k => { map.delete(k) },
      },
    }).run()
    expect(ok.status).toBe('ok')
    expect(map.size).toBe(0) // probe key cleaned up

    const broken = await CacheCheck.new({
      store: {
        set: () => {},
        get: () => 'wrong-value',
      },
    }).run()
    expect(broken.status).toBe('failed')
  })

  test('countJobRows reads only a missing table as zero', async () => {
    const failing = (message: string) => ({ unsafe: () => ({ execute: async () => { throw new Error(message) } }) })
    expect(await countJobRows(failing('no such table: jobs'), 'jobs')).toBe(0)
    expect(await countJobRows(failing('relation "failed_jobs" does not exist'), 'failed_jobs')).toBe(0)
    // An unreachable database is not an empty queue.
    await expect(countJobRows(failing('connect ECONNREFUSED 127.0.0.1:5432'), 'jobs')).rejects.toThrow('ECONNREFUSED')
    expect(await countJobRows({ unsafe: () => ({ execute: async () => [{ count: '7' }] }) }, 'jobs')).toBe(7)
  })

  test('QueueCheck evaluates failed and pending job thresholds', async () => {
    expect((await QueueCheck.new({ getStats: () => ({ failed: 0, pending: 5 }) }).run()).status).toBe('ok')
    expect((await QueueCheck.new({
      warnFailedJobs: 2,
      failFailedJobs: 10,
      getStats: () => ({ failed: 3, pending: 0 }),
    }).run()).status).toBe('warning')
    expect((await QueueCheck.new({
      warnFailedJobs: 2,
      failFailedJobs: 10,
      getStats: () => ({ failed: 12, pending: 0 }),
    }).run()).status).toBe('failed')
    expect((await QueueCheck.new({
      warnPendingJobs: 50,
      failPendingJobs: 100,
      getStats: () => ({ failed: 0, pending: 150 }),
    }).run()).status).toBe('failed')
  })

  test('ScheduleCheck checks heartbeat freshness', async () => {
    const now = 1_700_000_000_000
    expect((await ScheduleCheck.new({ now: () => now }).run()).status).toBe('failed')

    recordScheduleHeartbeat(now - 30_000)
    expect((await ScheduleCheck.new({ maxAgeSeconds: 120, warnAgeSeconds: 60, now: () => now }).run()).status).toBe('ok')

    recordScheduleHeartbeat(now - 90_000)
    expect((await ScheduleCheck.new({ maxAgeSeconds: 120, warnAgeSeconds: 60, now: () => now }).run()).status).toBe('warning')

    recordScheduleHeartbeat(now - 180_000)
    expect((await ScheduleCheck.new({ maxAgeSeconds: 120, now: () => now }).run()).status).toBe('failed')
  })

  test('DiskSpaceCheck supports injectable thresholds and real statfs', async () => {
    expect((await DiskSpaceCheck.new({ getDiskUsage: () => ({ usedPercent: 45 }) }).run()).status).toBe('ok')
    expect((await DiskSpaceCheck.new({ warnWhenUsedPercent: 70, failWhenUsedPercent: 90, getDiskUsage: () => ({ usedPercent: 75 }) }).run()).status).toBe('warning')
    expect((await DiskSpaceCheck.new({ warnWhenUsedPercent: 70, failWhenUsedPercent: 90, getDiskUsage: () => ({ usedPercent: 95 }) }).run()).status).toBe('failed')

    // Real statfs probe against root filesystem succeeds with percentage metadata
    const live = await DiskSpaceCheck.new({ warnWhenUsedPercent: 100, failWhenUsedPercent: 101 }).run()
    expect(live.status).toBe('ok')
    expect(typeof live.meta?.usedPercent).toBe('number')
  })

  test('MemoryCheck evaluates RSS and heapUsed thresholds', () => {
    const mb = 1024 * 1024
    expect(MemoryCheck.new({ warnMb: 512, failMb: 1024, getMemoryUsage: () => ({ rss: 200 * mb, heapUsed: 80 * mb }) }).run().status).toBe('ok')
    expect(MemoryCheck.new({ warnMb: 512, failMb: 1024, getMemoryUsage: () => ({ rss: 600 * mb, heapUsed: 80 * mb }) }).run().status).toBe('warning')
    expect(MemoryCheck.new({ warnMb: 512, failMb: 1024, getMemoryUsage: () => ({ rss: 1200 * mb, heapUsed: 80 * mb }) }).run().status).toBe('failed')
    expect(MemoryCheck.new({ metric: 'heapUsed', warnMb: 100, failMb: 200, getMemoryUsage: () => ({ rss: 500 * mb, heapUsed: 250 * mb }) }).run().status).toBe('failed')
  })

  test('EnvironmentCheck verifies expected APP_ENV', () => {
    expect(EnvironmentCheck.new({ expected: 'production', getEnv: () => 'production' }).run().status).toBe('ok')
    expect(EnvironmentCheck.new({ expected: 'production', getEnv: () => 'local' }).run().status).toBe('failed')
  })

  test('DebugModeCheck warns or fails when APP_DEBUG or DEBUG is true in production', () => {
    expect(DebugModeCheck.new({ isDebug: () => false, getEnv: () => 'production' }).run().status).toBe('ok')
    expect(DebugModeCheck.new({ isDebug: () => true, getEnv: () => 'local' }).run().status).toBe('ok')
    expect(DebugModeCheck.new({ isDebug: () => true, getEnv: () => 'production' }).run().status).toBe('failed')
    expect(DebugModeCheck.new({ isDebug: () => true, getEnv: () => 'prod' }).run().status).toBe('failed')
    expect(DebugModeCheck.new({ isDebug: () => true, getEnv: () => 'production', severity: 'warning' }).run().status).toBe('warning')
    expect(DebugModeCheck.new({ isDebug: () => true, getEnv: () => 'staging', alwaysEnforce: true }).run().status).toBe('failed')

    const prevAppDebug = process.env.APP_DEBUG
    const prevDebug = process.env.DEBUG
    try {
      delete process.env.APP_DEBUG
      process.env.DEBUG = 'true'
      expect(DebugModeCheck.new({ getEnv: () => 'production' }).run().status).toBe('failed')
      expect(DebugModeCheck.new({ getEnv: () => 'development' }).run().shortSummary).toBe('Debug enabled (development)')
    }
    finally {
      if (prevAppDebug === undefined) delete process.env.APP_DEBUG
      else process.env.APP_DEBUG = prevAppDebug
      if (prevDebug === undefined) delete process.env.DEBUG
      else process.env.DEBUG = prevDebug
    }
  })

  test('PingCheck performs HTTP probe and handles status codes and failures', async () => {
    const ok = await PingCheck.new({
      url: 'https://status.example.test/ping',
      fetcher: (async () => new Response('pong', { status: 200 })) as unknown as typeof fetch,
    }).run()
    expect(ok.status).toBe('ok')

    const badStatus = await PingCheck.new({
      url: 'https://status.example.test/ping',
      fetcher: (async () => new Response('error', { status: 503 })) as unknown as typeof fetch,
    }).run()
    expect(badStatus.status).toBe('failed')
    expect(badStatus.shortSummary).toContain('503')

    const netErr = await PingCheck.new({
      url: 'https://status.example.test/ping',
      fetcher: (async () => { throw new Error('DNS failed') }) as unknown as typeof fetch,
    }).run()
    expect(netErr.status).toBe('failed')
    expect(netErr.shortSummary).toContain('DNS failed')
  })
})

describe('HTTP endpoint handlers (createHealthResponse & createUpResponse)', () => {
  test('createHealthResponse returns 200 on ok/warning, 503 on failed, and supports JSON + HTML', async () => {
    const registry = createHealthRegistry()
    registry.checks([
      CustomCheck.new('db', () => HealthResult.ok('Connected')),
      CustomCheck.new('disk', () => HealthResult.warning('<script>alert(1)</script> 80%')),
    ])
    const warnReport = await registry.run()

    // JSON response -> 200 for warning
    const jsonRes = createHealthResponse(warnReport)
    expect(jsonRes.status).toBe(200)
    expect(jsonRes.headers.get('cache-control')).toContain('no-store')
    expect(await jsonRes.json()).toEqual(warnReport)

    // HTML response -> escapes XSS in summaries
    const htmlRes = createHealthResponse(warnReport, {
      format: 'auto',
      request: new Request('https://app.example.test/health', { headers: { Accept: 'text/html' } }),
    })
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get('content-type')).toContain('text/html')
    const html = await htmlRes.text()
    expect(html).toContain('Application Health')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<script>alert(1)</script>')

    // Failed report -> 503
    registry.register(CustomCheck.new('cache', () => HealthResult.failed('Redis down')))
    const failReport = await registry.run()
    const failRes = createHealthResponse(failReport)
    expect(failRes.status).toBe(503)
  })

  test('createUpResponse returns fast 200 liveness JSON with timestamp and uptime', async () => {
    const res = createUpResponse({ app: 'stacks-api', version: '1.2.3' })
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toContain('no-store')
    const body = await res.json() as Record<string, unknown>
    expect(body.ok).toBe(true)
    expect(body.status).toBe('up')
    expect(body.app).toBe('stacks-api')
    expect(body.version).toBe('1.2.3')
    expect(typeof body.timestamp).toBe('string')
    expect(typeof body.uptimeSeconds).toBe('number')
  })
})
