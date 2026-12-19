import { describe, expect, it } from 'bun:test'
import type { HealthNotificationPayload, HealthReport, HealthStatus } from '../src'
import {
  createHealthNotifier,
  createHealthRegistry,
  createOhDearHealthResponse,
  formatOhDearHealthReport,
  HealthResult,
  OHDEAR_SECRET_HEADER,
  verifyOhDearSecret,
} from '../src'

describe('HealthNotifier', () => {
  it('does not throttle the next transition when delivery fails', async () => {
    const registry = createHealthRegistry()
    let failed = false
    registry.register({ name: 'jobs', run: () => failed ? HealthResult.failed('Down') : HealthResult.warning('Slow') })
    const delivered: string[] = []
    const notifier = createHealthNotifier({
      notify: async (payload) => {
        if (payload.severity === 'warning')
          throw new Error('offline')
        delivered.push(payload.severity)
      },
    })
    notifier.attach(registry)
    await registry.run()
    expect(notifier.isThrottled('jobs')).toBe(false)
    failed = true
    await registry.run()
    expect(delivered).toEqual(['failed'])
    expect(notifier.isThrottled('jobs')).toBe(true)
  })

  it('dispatches alerts on warning/failed transitions, notifies on recovery, and enforces per-check throttle cooldown', async () => {
    let clock = 1_700_000_000_000
    const received: HealthNotificationPayload[] = []

    const registry = createHealthRegistry()
    let dbStatus: HealthStatus = 'ok'
    let redisStatus: HealthStatus = 'ok'

    registry.checks([
      {
        name: 'database',
        label: 'Primary Database',
        run: () => dbStatus === 'ok'
          ? HealthResult.ok('Connected')
          : dbStatus === 'warning'
            ? HealthResult.warning('Slow queries (800ms)')
            : HealthResult.failed('Connection refused', { host: 'db.local' }),
      },
      {
        name: 'redis',
        label: 'Redis Cache',
        run: () => redisStatus === 'ok'
          ? HealthResult.ok('PONG')
          : HealthResult.failed('Redis down'),
      },
    ])

    const notifier = createHealthNotifier({
      channels: ['slack', 'mail'],
      throttleMinutes: 15,
      notify: (payload) => { received.push(payload) },
      now: () => clock,
    })
    const detach = notifier.attach(registry)

    // 1. Initial healthy run (null -> ok) should NOT notify
    await registry.run()
    expect(received).toHaveLength(0)

    // 2. Database fails -> alerts immediately
    dbStatus = 'failed'
    await registry.run()
    expect(received).toHaveLength(1)
    expect(received[0]!.checkName).toBe('database')
    expect(received[0]!.severity).toBe('failed')
    expect(received[0]!.channels).toEqual(['slack', 'mail'])
    expect(received[0]!.previousStatus).toBe('ok')
    expect(received[0]!.currentStatus).toBe('failed')
    expect(notifier.isThrottled('database')).toBe(true)
    expect(notifier.isThrottled('redis')).toBe(false)

    // 3. Redis fails independently while database is throttled -> redis DOES alert
    redisStatus = 'failed'
    await registry.run()
    expect(received).toHaveLength(2)
    expect(received[1]!.checkName).toBe('redis')
    expect(received[1]!.severity).toBe('failed')

    // 4. Database transitions to warning 5 minutes later (still within 15m cooldown) -> throttled!
    clock += 5 * 60_000
    dbStatus = 'warning'
    await registry.run()
    expect(received).toHaveLength(2)

    // 5. Database recovers to ok -> recovery notification dispatched!
    clock += 2 * 60_000
    dbStatus = 'ok'
    await registry.run()
    expect(received).toHaveLength(3)
    expect(received[2]!.checkName).toBe('database')
    expect(received[2]!.severity).toBe('recovered')
    expect(received[2]!.message).toContain('recovered')

    // 6. Database flaps back to failed 1 minute later (still inside 15m window from first alert) -> throttled!
    clock += 1 * 60_000
    dbStatus = 'failed'
    await registry.run()
    expect(received).toHaveLength(3)

    // 7. After cooldown expires (>= 15m from first alert), next status change alerts again!
    clock += 10 * 60_000
    dbStatus = 'warning'
    await registry.run()
    expect(received).toHaveLength(4)
    expect(received[3]!.checkName).toBe('database')
    expect(received[3]!.severity).toBe('warning')

    detach()
  })

  it('respects notifyOnRecovery: false and isolates throwing notify callbacks', async () => {
    const registry = createHealthRegistry()
    let ok = false
    registry.register({
      name: 'queue',
      label: 'Queue Worker',
      run: () => ok ? HealthResult.ok('Running') : HealthResult.failed('Stopped'),
    })

    const events: string[] = []
    const notifier = createHealthNotifier({
      notifyOnRecovery: false,
      notify: (p) => {
        events.push(p.severity)
        throw new Error('webhook timeout')
      },
    })
    notifier.attach(registry)

    await expect(registry.run()).resolves.toBeDefined()
    ok = true
    await expect(registry.run()).resolves.toBeDefined()
    expect(events).toEqual(['failed'])
  })
})

describe('Oh Dear health check integration', () => {
  const sampleReport: HealthReport = {
    ok: false,
    status: 'failed',
    timestamp: '2026-12-04T20:00:00.000Z',
    durationMs: 12.5,
    checks: [
      {
        name: 'database',
        label: 'Database',
        status: 'ok',
        shortSummary: 'Connected (2ms)',
        meta: { latencyMs: 2 },
        durationMs: 2.1,
        checkedAt: '2026-12-04T20:00:00.000Z',
      },
      {
        name: 'disk',
        label: 'Disk Space',
        status: 'failed',
        shortSummary: '96% used',
        notificationMessage: 'Disk usage exceeded 95% threshold.',
        meta: { usedPercent: 96 },
        durationMs: 4.3,
        checkedAt: '2026-12-04T20:00:00.000Z',
      },
    ],
  }

  it('formats a HealthReport into the exact Oh Dear JSON schema', () => {
    const formatted = formatOhDearHealthReport(sampleReport)
    expect(formatted.finishedAt).toBe(Math.floor(Date.parse('2026-12-04T20:00:00.000Z') / 1000))
    expect(formatted.checkResults).toEqual([
      {
        name: 'database',
        label: 'Database',
        notificationMessage: '',
        shortSummary: 'Connected (2ms)',
        status: 'ok',
        meta: { latencyMs: 2 },
      },
      {
        name: 'disk',
        label: 'Disk Space',
        notificationMessage: 'Disk usage exceeded 95% threshold.',
        shortSummary: '96% used',
        status: 'failed',
        meta: { usedPercent: 96 },
      },
    ])
  })

  it('verifies oh-dear-health-check-secret in constant time', () => {
    const validReq = new Request('https://app.test/health/oh-dear', {
      headers: { [OHDEAR_SECRET_HEADER]: 'super-secret-value' },
    })
    const wrongReq = new Request('https://app.test/health/oh-dear', {
      headers: { [OHDEAR_SECRET_HEADER]: 'wrong' },
    })
    const missingReq = new Request('https://app.test/health/oh-dear')

    expect(verifyOhDearSecret(validReq, 'super-secret-value')).toBe(true)
    expect(verifyOhDearSecret(wrongReq, 'super-secret-value')).toBe(false)
    expect(verifyOhDearSecret(missingReq, 'super-secret-value')).toBe(false)
    expect(verifyOhDearSecret(validReq, '')).toBe(false)

    // Plain object headers (case-insensitive)
    expect(verifyOhDearSecret({ headers: { 'Oh-Dear-Health-Check-Secret': 'abc123' } }, 'abc123')).toBe(true)
  })

  it('creates 200 Oh Dear JSON response and enforces 401 when secret is configured', async () => {
    // Open endpoint (no secret)
    const openRes = createOhDearHealthResponse(sampleReport)
    expect(openRes.status).toBe(200)
    expect(openRes.headers.get('Content-Type')).toBe('application/json; charset=utf-8')
    expect(openRes.headers.get('Cache-Control')).toBe('no-store')
    const openJson = await openRes.json() as { finishedAt: number, checkResults: unknown[] }
    expect(openJson.checkResults).toHaveLength(2)

    // Protected endpoint without header -> 401
    const unauthRes = createOhDearHealthResponse(sampleReport, {
      secret: 'top-secret',
      request: new Request('https://app.test/health/oh-dear'),
    })
    expect(unauthRes.status).toBe(401)

    // Protected endpoint with matching header -> 200
    const authRes = createOhDearHealthResponse(sampleReport, {
      secret: 'top-secret',
      request: new Request('https://app.test/health/oh-dear', {
        headers: { [OHDEAR_SECRET_HEADER]: 'top-secret' },
      }),
    })
    expect(authRes.status).toBe(200)
    const authJson = await authRes.json() as { finishedAt: number, checkResults: Array<{ name: string }> }
    expect(authJson.checkResults[0]!.name).toBe('database')
  })
})
