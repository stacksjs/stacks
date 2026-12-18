import { describe, expect, it } from 'bun:test'
import {
  buildLivenessProbe,
  composeOperationalDigest,
  createSecurityAuditEvent,
  decodeGeohash,
  detectNumericAnomaly,
  encodeGeohash,
  evaluateReadinessProbes,
  geohashNeighbors,
  resolveRequestId,
} from '../src/index'

describe('Wave 7 Stacks Core Security Primitives', () => {
  it('validates X-Request-Id against CRLF injection and scrubs secrets in audit events', () => {
    expect(resolveRequestId({ 'x-request-id': 'req_abc12345678' })).toBe('req_abc12345678')
    const injected = resolveRequestId({ 'x-request-id': 'bad\r\nFAKE LOG' })
    expect(injected).not.toContain('\n')
    expect(injected.length).toBeGreaterThanOrEqual(32)

    const ev = createSecurityAuditEvent({
      requestId: 'req_abc12345678',
      category: 'auth',
      action: 'login',
      outcome: 'deny',
      metadata: { token: 'secret', detail: 'Bearer abcdefghijklmnopqrstuvwx' },
    })
    expect(ev.metadata.token).toBe('[REDACTED]')
    expect(ev.metadata.detail).toBe('[REDACTED_SECRET]')
  })

  it('evaluates liveness and readiness probes with HTTP 200 vs 503 status', async () => {
    const live = buildLivenessProbe('openfarming')
    expect(live.ok).toBe(true)
    expect(live.status).toBe('alive')

    const healthy = await evaluateReadinessProbes([
      { name: 'sqlite', check: () => ({ ok: true }) },
      { name: 'weather', critical: false, check: () => ({ ok: false, detail: 'fallback active' }) },
    ])
    expect(healthy.status).toBe('degraded')
    expect(healthy.httpStatus).toBe(200)

    const failed = await evaluateReadinessProbes([
      { name: 'sqlite', critical: true, check: () => ({ ok: false, detail: 'disk full' }) },
    ])
    expect(failed.status).toBe('fail')
    expect(failed.httpStatus).toBe(503)
  })

  it('encodes, decodes, and computes 9-cell Geohash neighborhoods accurately', () => {
    const gh = encodeGeohash(48.621, 12.184, 5)
    expect(gh).toHaveLength(5)
    const decoded = decodeGeohash(gh)
    expect(decoded.latitude).toBeCloseTo(48.62, 1)
    expect(decoded.longitude).toBeCloseTo(12.18, 1)
    const neighbors = geohashNeighbors(gh)
    expect(neighbors.length).toBe(9)
    expect(neighbors).toContain(gh)
  })

  it('detects statistical Z-score and hard-ceiling telemetry anomalies and composes clean digests', () => {
    const normal = detectNumericAnomaly(42.2, [41.8, 42.0, 42.1, 41.9, 42.3], { zThreshold: 3, hardMax: 65 })
    expect(normal.anomalous).toBe(false)

    const spike = detectNumericAnomaly(54.0, [41.8, 42.0, 42.1, 41.9, 42.3], { zThreshold: 3, hardMax: 65 })
    expect(spike.anomalous).toBe(true)
    expect(spike.zScore).toBeGreaterThan(3)

    const digest = composeOperationalDigest({
      subject: 'Weekly Digest - Hofgut',
      recipientName: 'Anna <Owner>',
      organizationName: 'Hofgut Lindenbach',
      periodLabel: '2026-W24',
      metrics: [{ label: 'Herbicide saved', value: '48.2 L' }],
      highlights: ['Zero safety incidents'],
      actionItems: ['Renew SORA permit in 21 days'],
      dashboardUrl: 'https://openfarm.ing/dashboard',
    })
    expect(digest.html).toContain('Anna &lt;Owner&gt;')
    expect(digest.text).not.toContain('\u2014')
    expect(digest.html).not.toContain('\u2014')
  })
})
