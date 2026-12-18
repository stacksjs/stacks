import { describe, expect, it } from 'bun:test'
import {
  buildSignedWebhookEnvelope,
  capabilityUrlHeaders,
  computePolygonAreaHectares,
  computeWebhookRetryDelaySeconds,
  createCircuitBreaker,
  createSseChannelHub,
  evaluateGdprErasurePlan,
  hasRingSelfIntersection,
  haversineDistanceMeters,
  issueScopedToken,
  normalizeRingToUnitSquare,
  pointInPolygon,
  recordWebhookOutcome,
  rotateScopedToken,
  verifyScopedToken,
} from '../src/index'

describe('Wave 5 Stacks Core Security Primitives', () => {
  it('fans out tenant-scoped SSE events with Last-Event-ID replay and clean abort cleanup', async () => {
    const hub = createSseChannelHub({ maxBufferPerTenant: 10, maxSubscribersPerTenant: 2 })
    const first = hub.publish('farm-1', 'security.alert', { severity: 'high' })
    hub.publish('farm-1', 'security.mode', { mode: 'night_armed' })
    hub.publish('farm-2', 'security.alert', { severity: 'low' })

    const missed = hub.recentEvents('farm-1', first.id)
    expect(missed).toHaveLength(1)
    expect(missed[0]?.event).toBe('security.mode')

    const ac = new AbortController()
    const res = hub.createResponse('farm-1', { lastEventId: first.id, signal: ac.signal })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    expect(hub.subscriberCount('farm-1')).toBe(1)

    ac.abort()
    expect(hub.subscriberCount('farm-1')).toBe(0)
  })

  it('issues, verifies, enforces scopes, and rotates prefixed machine API tokens with grace window', () => {
    const now = new Date('2026-06-15T10:00:00Z')
    const issued = issueScopedToken({
      namespace: 'of_live',
      label: 'Edge Dock 1',
      scopes: ['edge:ingest', 'security:read'],
      expiresInDays: 30,
      now,
    })

    expect(issued.plaintext.startsWith(`${issued.record.prefix}_`)).toBe(true)
    expect(verifyScopedToken(issued.plaintext, issued.record, 'edge:ingest', now).valid).toBe(true)
    expect(verifyScopedToken(issued.plaintext, issued.record, 'fleet:write', now).valid).toBe(false)

    const rotated = rotateScopedToken(issued.record, { graceMinutes: 30, now })
    expect(verifyScopedToken(rotated.plaintext, rotated.record, 'edge:ingest', now).valid).toBe(true)
    const graceCheck = verifyScopedToken(issued.plaintext, rotated.record, 'edge:ingest', new Date('2026-06-15T10:15:00Z'))
    expect(graceCheck.valid).toBe(true)
    expect(graceCheck.usedPreviousKey).toBe(true)

    const afterGrace = verifyScopedToken(issued.plaintext, rotated.record, 'edge:ingest', new Date('2026-06-15T11:00:00Z'))
    expect(afterGrace.valid).toBe(false)
  })

  it('trips circuit breaker after threshold failures, serves fallback, and recovers on reset', async () => {
    const cb = createCircuitBreaker({ name: 'weather-api', failureThreshold: 2, resetTimeoutMs: 5_000 })
    const fail = async (): Promise<string> => {
      throw new Error('upstream 503')
    }

    expect(await cb.execute(fail, () => 'fallback-1')).toBe('fallback-1')
    expect(cb.snapshot().state).toBe('closed')
    expect(await cb.execute(fail, () => 'fallback-2')).toBe('fallback-2')
    expect(cb.snapshot().state).toBe('open')
    expect(cb.snapshot().totalTrips).toBe(1)

    cb.reset()
    expect(cb.snapshot().state).toBe('closed')
    expect(await cb.execute(async () => 'live')).toBe('live')
  })

  it('signs dual-secret outbound webhooks, blocks SSRF targets, and auto-pauses after consecutive failures', () => {
    const blocked = buildSignedWebhookEnvelope({ url: 'http://127.0.0.1:8080/hook', secret: 's1' }, 'test', { ok: true })
    expect(blocked.safe).toBe(false)

    const env = buildSignedWebhookEnvelope(
      { url: 'https://vds.example.com/alerts', secret: 'new-secret', previousSecret: 'old-secret' },
      'incident.escalated',
      { id: 9 },
    )
    expect(env.safe).toBe(true)
    expect(env.headers['X-Stacks-Signature']).toContain('v1=')
    expect(env.headers['X-Stacks-Signature']).toContain('v1_prev=')
    expect(computeWebhookRetryDelaySeconds(3)).toBe(60)

    let ep = {
      id: 'wh-1',
      url: 'https://vds.example.com/alerts',
      secret: 's1',
      events: ['*'],
      active: true,
      consecutiveFailures: 0,
    }
    let lastPaused = false
    for (let i = 1; i <= 3; i++) {
      const res = recordWebhookOutcome(ep, { event: 'incident.escalated', attempt: i, ok: false, status: 502, maxConsecutiveFailures: 3 })
      ep = res.endpoint
      lastPaused = res.receipt.endpointPaused
    }
    expect(lastPaused).toBe(true)
    expect(ep.active).toBe(false)
  })

  it('builds capability-URL headers, evaluates GDPR Art. 17 erasure plans, and computes WGS84 polygon metrics', () => {
    const headers = capabilityUrlHeaders()
    expect(headers['Referrer-Policy']).toBe('no-referrer')
    expect(headers['Cache-Control']).toContain('no-store')
    expect(headers['X-Robots-Tag']).toContain('noindex')

    const plan = evaluateGdprErasurePlan(42, [
      { category: 'profile', recordCount: 1 },
      { category: 'spray_journal', recordCount: 12, statutoryRetainUntil: '2029-12-31T00:00:00Z', legalBasis: 'PflSchG §11' },
      { category: 'security_evidence', recordCount: 1, legalHoldActive: true },
    ], new Date('2026-06-15T00:00:00Z'))
    expect(plan.canDeleteAccountImmediately).toBe(false)
    expect(plan.decisions[0]?.action).toBe('erase_immediately')
    expect(plan.decisions[1]?.action).toBe('anonymize_retain_statutory')
    expect(plan.decisions[2]?.action).toBe('preserve_legal_hold')
    expect(plan.receiptSha256).toHaveLength(64)

    const square: Array<[number, number]> = [
      [10.0, 52.6],
      [10.002, 52.6],
      [10.002, 52.602],
      [10.0, 52.602],
    ]
    const ha = computePolygonAreaHectares(square)
    expect(ha).toBeGreaterThan(2.5)
    expect(ha).toBeLessThan(3.5)
    expect(hasRingSelfIntersection(square)).toBe(false)
    expect(pointInPolygon([10.001, 52.601], square)).toBe(true)
    expect(pointInPolygon([10.05, 52.65], square)).toBe(false)
    expect(haversineDistanceMeters([10.0, 52.6], [10.0, 52.601])).toBeGreaterThan(100)

    const bowtie: Array<[number, number]> = [
      [10.0, 52.6],
      [10.002, 52.602],
      [10.002, 52.6],
      [10.0, 52.602],
    ]
    expect(hasRingSelfIntersection(bowtie)).toBe(true)

    const norm = normalizeRingToUnitSquare(square)
    expect(norm.normalized).toHaveLength(4)
    expect(norm.centroid[0]).toBeCloseTo(10.001, 4)
  })
})
