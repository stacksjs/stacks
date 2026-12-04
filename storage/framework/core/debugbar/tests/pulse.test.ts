import { afterEach, describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { createPulseRecorder, Pulse, renderPulseDashboardHtml } from '../src/pulse'
import { teardown, temporaryDirectory } from './helpers'

afterEach(() => {
  Pulse.reset()
  Pulse.configure({ enabled: true, slowRequestMs: 1000, slowQueryMs: 100, slowOutboundMs: 1000, slowJobMs: 1000, maxEntriesPerBucket: 200 })
  teardown()
})

describe('Pulse APM recorder', () => {
  it('records slow requests, slow queries, slow outbound HTTP, and slow jobs respecting thresholds', () => {
    const pulse = createPulseRecorder({
      slowRequestMs: 500,
      slowQueryMs: 50,
      slowOutboundMs: 300,
      slowJobMs: 250,
    })

    // Fast vs slow requests
    pulse.recordRequest({ method: 'GET', path: '/api/fast', status: 200, durationMs: 120, userId: 'u-1' })
    pulse.recordRequest({ method: 'POST', path: '/api/checkout', status: 201, durationMs: 850, userId: 'u-1' })
    pulse.recordRequest({ method: 'GET', path: '/api/reports', status: 200, durationMs: 1450, userId: 'u-2' })

    const slowReqs = pulse.slowRequests()
    expect(slowReqs).toHaveLength(2)
    expect(slowReqs[0]!.path).toBe('/api/reports')
    expect(slowReqs[1]!.path).toBe('/api/checkout')

    // Fast vs slow queries
    pulse.recordQuery({ sql: 'SELECT 1', durationMs: 5 })
    pulse.recordQuery({ sql: `SELECT * FROM users WHERE email = 'alice@example.com' AND id = 42`, durationMs: 125, connection: 'sqlite', location: 'app/Actions/UserAction.ts:12' })

    const slowQs = pulse.slowQueries()
    expect(slowQs).toHaveLength(1)
    expect(slowQs[0]!.sql).not.toContain('alice@example.com')
    expect(slowQs[0]!.sql).not.toContain('42')
    expect(slowQs[0]!.sql).toContain('?')
    expect(slowQs[0]!.connection).toBe('sqlite')
    expect(slowQs[0]!.location).toBe('app/Actions/UserAction.ts:12')

    // Outbound HTTP
    pulse.recordOutboundHttp({ method: 'GET', url: 'https://api.stripe.com/v1/charges?api_key=sk_live_12345&email=bob@test.com', status: 200, durationMs: 650 })
    pulse.recordOutboundHttp({ method: 'GET', url: 'https://fast.example.com/ok', status: 200, durationMs: 50 })

    const slowOut = pulse.slowOutboundHttp()
    expect(slowOut).toHaveLength(1)
    expect(slowOut[0]!.host).toBe('api.stripe.com')
    expect(slowOut[0]!.url).not.toContain('sk_live_12345')
    expect(slowOut[0]!.url).not.toContain('bob@test.com')
    expect(slowOut[0]!.url).toContain('[redacted]')

    // Jobs & queue stats
    pulse.recordJob({ name: 'FastJob', queue: 'default', status: 'processed', durationMs: 40 })
    pulse.recordJob({ name: 'ExportCsvJob', queue: 'exports', status: 'processed', durationMs: 520 })
    pulse.recordJob({ name: 'ChargeCardJob', queue: 'billing', status: 'failed', durationMs: 340, error: 'Bearer eyJhbGciOiJIUzI1NiJ9.secret failed for alice@example.com' })
    pulse.recordJob({ name: 'RetryJob', queue: 'billing', status: 'released', durationMs: 100 })

    const slowJobs = pulse.slowJobs()
    expect(slowJobs).toHaveLength(2)
    expect(slowJobs[0]!.name).toBe('ExportCsvJob')
    expect(slowJobs[1]!.error).not.toContain('alice@example.com')
    expect(slowJobs[1]!.error).not.toContain('eyJhbGciOiJIUzI1NiJ9')

    const qStats = pulse.queueStats()
    expect(qStats.processed).toBe(2)
    expect(qStats.failed).toBe(1)
    expect(qStats.released).toBe(1)
    expect(qStats.total).toBe(4)
    expect(qStats.avgDurationMs).toBe(250)
  })

  it('tracks cache hit rates, top cache keys, aggregated exceptions, and top active users', () => {
    const pulse = createPulseRecorder()

    pulse.recordCache({ key: 'products:featured', hit: true })
    pulse.recordCache({ key: 'products:featured', hit: true })
    pulse.recordCache({ key: 'products:featured', hit: false })
    pulse.recordCache({ key: 'settings:global', hit: true })

    const cache = pulse.cacheStats()
    expect(cache.hits).toBe(3)
    expect(cache.misses).toBe(1)
    expect(cache.hitRate).toBe(0.75)
    expect(cache.topKeys[0]!.key).toBe('products:featured')
    expect(cache.topKeys[0]!.total).toBe(3)

    // Exceptions deduplication & PII redaction
    pulse.recordException({ name: 'ValidationError', message: 'Invalid email alice@example.com', file: 'app/Actions/Signup.ts', line: 44 })
    pulse.recordException({ name: 'ValidationError', message: 'Invalid email bob@example.com', file: 'app/Actions/Signup.ts', line: 44, count: 2 })
    pulse.recordException({ name: 'TimeoutError', message: 'Upstream timeout', file: 'app/Services/Pay.ts', line: 88 })

    const ex = pulse.exceptions()
    expect(ex).toHaveLength(2)
    // Both emails redact to [redacted], so identical signatures coalesce cleanly
    expect(ex[0]!.name).toBe('ValidationError')
    expect(ex[0]!.count).toBe(3)
    expect(ex[0]!.message).not.toContain('alice@example.com')
    expect(ex[0]!.message).not.toContain('bob@example.com')

    // Top active users (both direct and via recordRequest)
    pulse.recordUserRequest('user-99')
    pulse.recordUserRequest('user-99')
    pulse.recordUserRequest('user-99')
    pulse.recordUserRequest('user-42')
    pulse.recordRequest({ method: 'GET', path: '/profile', status: 200, durationMs: 10, userId: 'user-42' })

    const users = pulse.topUsers(2)
    expect(users).toHaveLength(2)
    expect(users[0]!.userId).toBe('user-99')
    expect(users[0]!.requests).toBe(3)
    expect(users[1]!.userId).toBe('user-42')
    expect(users[1]!.requests).toBe(2)
  })

  it('enforces bounded memory via ring buffers and capped maps', () => {
    const pulse = createPulseRecorder({
      slowRequestMs: 10,
      slowQueryMs: 10,
      maxEntriesPerBucket: 5,
    })

    for (let i = 0; i < 50; i++) {
      pulse.recordRequest({ method: 'GET', path: `/item/${i}`, status: 200, durationMs: 100 + i, userId: `user-${i}` })
      pulse.recordQuery({ sql: `SELECT * FROM t${i}`, durationMs: 50 + i })
      pulse.recordCache({ key: `cache:key:${i}`, hit: i % 2 === 0 })
      pulse.recordException({ name: `Err${i}`, message: `Failure #${i}` })
    }

    expect(pulse.slowRequests(100)).toHaveLength(5)
    expect(pulse.slowQueries(100)).toHaveLength(5)
    expect(pulse.exceptions(100)).toHaveLength(5)
    expect(pulse.cacheStats(100).topKeys).toHaveLength(5)
    expect(pulse.topUsers(100)).toHaveLength(5)
    // Totals still reflect all 50 events
    expect(pulse.snapshot().totals.requests).toBe(50)
  })

  it('redacts sensitive query parameters in request paths and embedded credentials in outbound URLs', () => {
    const pulse = createPulseRecorder({ slowRequestMs: 0, slowOutboundMs: 0 })

    pulse.recordRequest({
      method: 'GET',
      path: '/reset?token=secret123&email=user@corp.com&page=1',
      status: 200,
      durationMs: 10,
    })
    pulse.recordOutboundHttp({
      method: 'POST',
      url: 'https://admin:superpass@hooks.example.com/notify?secret=xyz',
      status: 200,
      durationMs: 20,
    })

    const req = pulse.slowRequests()[0]!
    expect(req.path).not.toContain('secret123')
    expect(req.path).not.toContain('user@corp.com')
    expect(req.path).toContain('page=1')

    const out = pulse.slowOutboundHttp()[0]!
    expect(out.url).not.toContain('admin')
    expect(out.url).not.toContain('superpass')
    expect(out.url).not.toContain('xyz')
    expect(out.url).toContain('https://hooks.example.com/notify')
  })

  it('reports system vitals, full snapshot, reset, and no-op behavior when disabled', () => {
    const pulse = createPulseRecorder({ enabled: false, slowRequestMs: 0 })
    pulse.recordRequest({ method: 'GET', path: '/ignored', status: 200, durationMs: 9999, userId: 'u1' })
    pulse.recordCache({ key: 'k', hit: true })
    expect(pulse.slowRequests()).toHaveLength(0)
    expect(pulse.cacheStats().hits).toBe(0)

    pulse.configure({ enabled: true })
    pulse.recordRequest({ method: 'GET', path: '/active', status: 200, durationMs: 50 })

    const vitals = pulse.systemVitals()
    expect(vitals.rssMb).toBeGreaterThan(0)
    expect(vitals.heapUsedMb).toBeGreaterThan(0)
    expect(vitals.uptimeSeconds).toBeGreaterThanOrEqual(0)
    expect(vitals.bunVersion).toBeTruthy()
    expect(vitals.loadAvg).toHaveLength(3)

    const snap = pulse.snapshot()
    expect(snap.enabled).toBe(true)
    expect(snap.slowRequests).toHaveLength(1)
    expect(snap.systemVitals.bunVersion).toBe(vitals.bunVersion)

    pulse.reset()
    expect(pulse.slowRequests()).toHaveLength(0)
    expect(pulse.snapshot().totals.requests).toBe(0)
  })

  it('supports optional SQLite persistence across recorder instances', () => {
    const sqlitePath = join(temporaryDirectory(), 'pulse.sqlite')

    const first = createPulseRecorder({ slowRequestMs: 100, slowQueryMs: 50, sqlitePath })
    first.recordRequest({ method: 'POST', path: '/api/heavy', status: 200, durationMs: 1200 })
    first.recordQuery({ sql: 'SELECT * FROM orders WHERE total > 500', durationMs: 220 })
    first.recordException({ name: 'DbError', message: 'Deadlock detected', file: 'db.ts', line: 10 })
    first.close()

    const second = createPulseRecorder({ slowRequestMs: 100, slowQueryMs: 50, sqlitePath })
    expect(second.slowRequests()).toHaveLength(1)
    expect(second.slowRequests()[0]!.path).toBe('/api/heavy')
    expect(second.slowQueries()).toHaveLength(1)
    expect(second.exceptions()).toHaveLength(1)
    second.reset()
    second.close()

    const third = createPulseRecorder({ sqlitePath })
    expect(third.slowRequests()).toHaveLength(0)
    third.close()
  })

  it('exposes the Pulse singleton and renders an XSS-safe self-hosted HTML dashboard', () => {
    Pulse.configure({ slowRequestMs: 10 })
    Pulse.recordRequest({ method: 'GET', path: '/<script>alert(1)</script>', status: 200, durationMs: 25, userId: 'admin-1' })
    Pulse.recordException({ name: 'XssError', message: '<script>alert(2)</script>' })
    Pulse.recordCache({ key: 'home', hit: true })

    const html = renderPulseDashboardHtml(Pulse.snapshot())
    expect(html).toContain('<!DOCTYPE html>')
    expect(html).toContain('Stacks Pulse APM')
    expect(html).toContain('100.0%')
    expect(html).toContain('admin-1')
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).not.toContain('<script>alert(2)</script>')
    expect(html).toContain('&lt;script&gt;alert(2)&lt;/script&gt;')
  })
})
