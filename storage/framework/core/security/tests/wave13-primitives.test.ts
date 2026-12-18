import { describe, expect, it } from 'bun:test'
import {
  classifyPayload,
  computeContentDigest,
  createConsentLedger,
  createJitElevationManager,
  createTenantQuotaGuard,
  evaluateEgressPolicy,
  exportSiemBatch,
  redactForClearance,
  signHttpMessage,
  toCefLine,
  toOcsfEvent,
  verifyHttpMessage,
} from '../src/index'

describe('Wave 13 Stacks Core Security Primitives', () => {
  it('classifies payloads, blocks non-compliant egress, and redacts above clearance', () => {
    const payload = {
      fieldName: 'Nordfeld',
      marginEur: 420,
      ownerEmail: 'bauer@example.de',
      c2_channel_secret: 'super-secret-key',
    }
    const cls = classifyPayload(payload)
    expect(cls.highestLevel).toBe('critical_infra')
    expect(cls.findings.length).toBeGreaterThanOrEqual(3)

    const blocked = evaluateEgressPolicy(payload, { destination: 'partner_webhook', maxAllowedLevel: 'confidential' })
    expect(blocked.allowed).toBe(false)
    expect(blocked.blockedPaths).toContain('ownerEmail')
    expect(blocked.blockedPaths).toContain('c2_channel_secret')

    const redacted = evaluateEgressPolicy(payload, { destination: 'partner_webhook', maxAllowedLevel: 'confidential', allowRedaction: true })
    expect(redacted.allowed).toBe(true)
    const out = redacted.redactedPayload as Record<string, unknown>
    expect(out.marginEur).toBe(420)
    expect(out.ownerEmail).toBe('[REDACTED:restricted_pii]')
    expect(out.c2_channel_secret).toBe('[REDACTED:critical_infra]')

    const direct = redactForClearance({ iban: 'DE89370400440532013000', crop: 'wheat' }, 'internal') as Record<string, unknown>
    expect(direct.crop).toBe('wheat')
    expect(direct.iban).toBe('[REDACTED:restricted_pii]')
  })

  it('tracks versioned GDPR consent grants, withdrawals, chain integrity, and signed proofs', () => {
    const ledger = createConsentLedger()
    ledger.recordConsent({
      subjectId: 'neighbor-12',
      purpose: 'camera_perimeter',
      policyVersion: '2026.1',
      policyTextHash: 'sha256:abc',
      granted: true,
      nowMs: 1_700_000_000_000,
    })
    expect(ledger.hasValidConsent('neighbor-12', 'camera_perimeter', '2026.1')).toBe(true)
    expect(ledger.hasValidConsent('neighbor-12', 'camera_perimeter', '2026.2')).toBe(false)

    ledger.recordConsent({
      subjectId: 'neighbor-12',
      purpose: 'camera_perimeter',
      policyVersion: '2026.1',
      policyTextHash: 'sha256:abc',
      granted: false,
      nowMs: 1_700_000_060_000,
    })
    expect(ledger.hasValidConsent('neighbor-12', 'camera_perimeter')).toBe(false)
    expect(ledger.verifyChain()).toBe(true)

    const proof = ledger.exportConsentProof('neighbor-12', 'signing-secret')
    expect(proof.chainValid).toBe(true)
    expect(proof.records.length).toBe(2)
    expect(proof.signature.length).toBe(64)
  })

  it('signs and verifies RFC 9421 HTTP messages and rejects path/body tampering or expiry', () => {
    const body = JSON.stringify({ event: 'emergency.halt', farmId: 7 })
    const nowSec = 1_800_000_000
    const signed = signHttpMessage({
      method: 'POST',
      path: '/webhooks/openfarming',
      body,
      keyId: 'wh_key_1',
      secret: 'top-secret-hmac',
      createdSec: nowSec,
      expiresInSec: 120,
    })
    expect(signed.contentDigest).toBe(computeContentDigest(body))

    const ok = verifyHttpMessage({
      method: 'POST',
      path: '/webhooks/openfarming',
      body,
      headers: signed.headers,
      secret: 'top-secret-hmac',
      nowSec: nowSec + 30,
    })
    expect(ok.valid).toBe(true)
    expect(ok.keyId).toBe('wh_key_1')

    const tamperedPath = verifyHttpMessage({
      method: 'POST',
      path: '/webhooks/other',
      body,
      headers: signed.headers,
      secret: 'top-secret-hmac',
      nowSec: nowSec + 30,
    })
    expect(tamperedPath.valid).toBe(false)
    expect(tamperedPath.reason).toBe('signature_mismatch')

    const expired = verifyHttpMessage({
      method: 'POST',
      path: '/webhooks/openfarming',
      body,
      headers: signed.headers,
      secret: 'top-secret-hmac',
      nowSec: nowSec + 300,
    })
    expect(expired.valid).toBe(false)
    expect(expired.reason).toBe('signature_expired')
  })

  it('enforces multi-dimensional tenant quotas with soft-warn and Retry-After headers', () => {
    const guard = createTenantQuotaGuard({
      api_requests: { limit: 10, windowSeconds: 60, softWarnRatio: 0.8 },
      flight_minutes: { limit: 100, windowSeconds: 3600 },
    })
    const now = 1_750_000_000_000
    const r1 = guard.consume('farm-1', 'api_requests', 8, now)
    expect(r1.allowed).toBe(true)
    expect(r1.softWarn).toBe(true)
    expect(r1.remaining).toBe(2)

    const r2 = guard.consume('farm-1', 'api_requests', 5, now)
    expect(r2.allowed).toBe(false)
    expect(r2.throttled).toBe(true)
    expect(Number(r2.headers['Retry-After'])).toBeGreaterThan(0)
    expect(guard.getThrottledTotal()).toBe(1)

    const snap = guard.snapshot('farm-1', now)
    expect(snap.api_requests!.utilizationPct).toBe(80)
  })

  it('manages JIT break-glass elevation with dual approval, anti-self-approval, expiry, and revocation', () => {
    const jit = createJitElevationManager({ maxTtlSeconds: 900 })
    const now = 1_750_000_000_000
    const grant = jit.requestElevation({
      actorId: 'op-1',
      scope: 'emergency:halt-override',
      reason: 'Storm power recovery at north dock',
      ticketId: 'INC-402',
      ttlSeconds: 600,
      requireDualApproval: true,
      nowMs: now,
    })
    expect(grant.status).toBe('pending_approval')
    expect(jit.isElevated('op-1', 'emergency:halt-override', now)).toBe(false)
    expect(() => jit.approveElevation(grant.id, 'op-1', now + 1000)).toThrow()

    const approved = jit.approveElevation(grant.id, 'deputy-2', now + 2000)
    expect(approved.status).toBe('active')
    expect(jit.isElevated('op-1', 'emergency:halt-override', now + 3000)).toBe(true)
    expect(jit.isElevated('op-1', 'emergency:halt-override', now + 700_000)).toBe(false)

    const grant2 = jit.requestElevation({
      actorId: 'op-1',
      scope: 'legal-hold:release',
      reason: 'Court order verified by counsel',
      requireDualApproval: false,
      nowMs: now,
    })
    expect(jit.isElevated('op-1', 'legal-hold:release', now + 1000)).toBe(true)
    jit.revokeElevation(grant2.id, 'admin-1', 'completed', now + 5000)
    expect(jit.isElevated('op-1', 'legal-hold:release', now + 6000)).toBe(false)
  })

  it('exports OCSF v1.1 JSON and ArcSight CEF lines with PII masking', () => {
    const event = {
      id: 'evt-99',
      timestamp: '2026-12-17T20:00:00.000Z',
      eventType: 'canary.triggered',
      title: 'Canary token presented | high risk',
      severity: 'critical' as const,
      actorId: 'api-client-4',
      actorEmail: 'attacker@example.org',
      sourceIp: '203.0.113.42',
      tenantId: 7,
      outcome: 'blocked' as const,
    }
    const ocsf = toOcsfEvent(event, { vendor: 'OpenFarming', product: 'FarmGuard' })
    expect(ocsf.severity_id).toBe(5)
    expect((ocsf.actor as { user: { email_addr: string } }).user.email_addr).toBe('at***@example.org')
    expect((ocsf.src_endpoint as { ip: string }).ip).toBe('203.0.0.0')

    const cef = toCefLine(event, { vendor: 'OpenFarming', product: 'FarmGuard' })
    expect(cef).toContain('CEF:0|OpenFarming|FarmGuard|1.0|canary.triggered|')
    expect(cef).toContain('\\|')
    expect(cef).toContain('src=203.0.0.0')

    const batch = exportSiemBatch([event], 'ocsf', { vendor: 'OpenFarming' })
    expect(batch.count).toBe(1)
    expect(batch.contentType).toBe('application/x-ndjson')
    expect(batch.sha256.length).toBe(64)
  })
})
