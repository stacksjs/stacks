import { describe, expect, it } from 'bun:test'
import {
  buildRawHmacWebhookEnvelope,
  compute35hWebhookRetryDelay,
  computeWebhookCanaryTransition,
  evaluateNetworkPolicy,
  evaluateRollingCapacity,
  ipv4InCidr,
} from '../src'

describe('@stacksjs/security rolling capacity, network policy, and webhook canary', () => {
  it('enforces dual hourly + 24h rolling caps, boost overlays, and auto-boost trigger', () => {
    const now = new Date('2026-12-30T12:00:00Z')
    const baseCfg = {
      baseEmailsPerHour: 100,
      baseEmailsPerDay: 600,
      autoBoost: { sku: 'micro_to_small', targetEmailsPerHour: 4000, targetEmailsPerDay: 24000, monthlyLimit: 3, usedThisMonth: 0 },
    }
    const ok = evaluateRollingCapacity(baseCfg, { sentLastHour: 50, sentLast24Hours: 200 }, 10, now)
    expect(ok.allowed).toBe(true)

    const hitHour = evaluateRollingCapacity(baseCfg, { sentLastHour: 100, sentLast24Hours: 200 }, 1, now)
    expect(hitHour.allowed).toBe(false)
    expect(hitHour.reason).toBe('hourly_cap')
    expect(hitHour.shouldAutoBoost).toBe(true)

    const boosted = evaluateRollingCapacity({
      ...baseCfg,
      activeBoost: {
        emailsPerHour: 4000,
        emailsPerDay: 24000,
        startsAt: '2026-12-30T00:00:00Z',
        endsAt: '2026-12-31T00:00:00Z',
        status: 'active',
      },
    }, { sentLastHour: 1000, sentLast24Hours: 5000 }, 10, now)
    expect(boosted.allowed).toBe(true)
    expect(boosted.limits.boostActive).toBe(true)
  })

  it('evaluates CIDR and ASN network allowlists', () => {
    expect(ipv4InCidr('203.0.113.42', '203.0.113.0/24')).toBe(true)
    expect(ipv4InCidr('198.51.100.1', '203.0.113.0/24')).toBe(false)

    const policy = { enabled: true, allowedCidrs: ['203.0.113.0/24'], allowedAsns: ['AS13335'] }
    expect(evaluateNetworkPolicy(policy, { ip: '203.0.113.9' }).allowed).toBe(true)
    expect(evaluateNetworkPolicy(policy, { ip: '198.51.100.9', asn: 13335 }).allowed).toBe(true)
    expect(evaluateNetworkPolicy(policy, { ip: '198.51.100.9', asn: 'AS99999' })).toMatchObject({ allowed: false, reason: 'network_not_allowed' })
  })

  it('runs 35h retry backoff, 8-failure canary circuit breaker, and raw HMAC envelopes', () => {
    expect(compute35hWebhookRetryDelay(1, () => 0)).toBe(300)
    expect(compute35hWebhookRetryDelay(5, () => 0)).toBe(86400)
    expect(compute35hWebhookRetryDelay(6, () => 0)).toBeNull()

    let state = { status: 'idle' as const, consecutiveFailures: 0, nextCanaryAt: null as string | null, lastSuccessAt: null as string | null, lastFailureAt: null as string | null }
    for (let i = 0; i < 8; i++) {
      state = computeWebhookCanaryTransition(state, false, new Date('2026-12-30T12:00:00Z'))
    }
    expect(state.status).toBe('down')
    expect(state.nextCanaryAt).not.toBeNull()

    const recovered = computeWebhookCanaryTransition(state, true, new Date('2026-12-30T12:05:00Z'))
    expect(recovered.status).toBe('up')
    expect(recovered.consecutiveFailures).toBe(0)

    const env = buildRawHmacWebhookEnvelope({
      url: 'https://hooks.example.com/events',
      secret: 'whsec_123',
      rawBody: '[{"event":"delivered"}]',
    })
    expect(env.safe).toBe(true)
    expect(env.headers['X-CommsHQ-Signature']).toMatch(/^sha256=[0-9a-f]{64}$/)
  })
})
