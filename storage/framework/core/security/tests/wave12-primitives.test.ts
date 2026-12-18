import { describe, expect, it } from 'bun:test'
import {
  createCanaryTokenManager,
  createPasskeyChallengeManager,
  createSqliteKvStore,
  evaluateRetentionDecisions,
  evaluateSloErrorBudget,
  isBlockedSsrfIp,
  validateOutboundSsrfUrl,
  verifyAuthenticatorSignCount,
  verifyMtlsClientPin,
} from '../src/index'

describe('Wave 12 Stacks Core Security Primitives', () => {
  it('manages single-use passkey challenges, detects authenticator clones, and verifies mTLS pins', () => {
    const kv = createSqliteKvStore(':memory:')
    const passkeys = createPasskeyChallengeManager(kv)
    const ch = passkeys.issueChallenge({
      userId: 7,
      ceremony: 'authentication',
      rpId: 'openfarm.ing',
      expectedOrigin: 'https://openfarm.ing',
    })
    expect(passkeys.consumeAndVerifyClientData({
      challenge: ch.challenge,
      origin: 'https://openfarm.ing',
      ceremony: 'authentication',
      rpId: 'openfarm.ing',
    }).valid).toBe(true)
    // Single-use replay fails
    expect(passkeys.consumeAndVerifyClientData({
      challenge: ch.challenge,
      origin: 'https://openfarm.ing',
      ceremony: 'authentication',
    }).valid).toBe(false)

    expect(verifyAuthenticatorSignCount(10, 11).valid).toBe(true)
    expect(verifyAuthenticatorSignCount(10, 10).possibleCloneDetected).toBe(true)

    const pin = 'ab'.repeat(32)
    const okPin = verifyMtlsClientPin(
      { fingerprintSha256: `SHA256:${pin}`, commonName: 'dock-01', notAfterIso: '2026-07-10T00:00:00Z' },
      { pinnedFingerprintsSha256: [pin], allowedCommonNames: ['dock-01'], minDaysRemaining: 20 },
      Date.parse('2026-06-30T00:00:00Z'),
    )
    expect(okPin.valid).toBe(true)
    expect(okPin.renewalWarning).toBe(true)
    kv.close()
  })

  it('blocks SSRF IPv4/IPv6/IMDS/mapped-IPv6 bypasses and evaluates GDPR retention rules', () => {
    expect(isBlockedSsrfIp('169.254.169.254').blocked).toBe(true)
    expect(isBlockedSsrfIp('::ffff:127.0.0.1').blocked).toBe(true)
    expect(isBlockedSsrfIp('::ffff:7f00:1').blocked).toBe(true)
    expect(isBlockedSsrfIp('100.64.12.5').blocked).toBe(true)
    expect(isBlockedSsrfIp('93.184.216.34').blocked).toBe(false)
    expect(validateOutboundSsrfUrl('https://hook.example/a', ['10.0.0.5']).allowed).toBe(false)
    expect(validateOutboundSsrfUrl('https://hook.example/a', ['93.184.216.34']).allowed).toBe(true)

    const nowMs = Date.parse('2026-06-01T00:00:00Z')
    const ret = evaluateRetentionDecisions([
      { recordId: 'clip-1', category: 'security_clip', createdAt: '2026-04-01T00:00:00Z' },
      { recordId: 'clip-2', category: 'security_clip', createdAt: '2026-04-01T00:00:00Z', legalHoldActive: true },
      { recordId: 'spray-1', category: 'spray_journal', createdAt: '2025-01-01T00:00:00Z' },
    ], [
      { category: 'security_clip', minStatutoryDays: 0, maxRetentionDays: 30 },
      { category: 'spray_journal', minStatutoryDays: 1095, maxRetentionDays: 1460 },
    ], nowMs)
    expect(ret.purgeIds).toEqual(['clip-1'])
    expect(ret.retainIds).toContain('clip-2')
    expect(ret.retainIds).toContain('spray-1')
  })

  it('trips honey canary tokens and detects SLO fast-burn alerts', () => {
    const kv = createSqliteKvStore(':memory:')
    const canaries = createCanaryTokenManager(kv, { prefix: 'of_canary_' })
    const minted = canaries.mintCanary(42, 'SQLite backup decoy')
    expect(minted.plaintext.startsWith('of_canary_')).toBe(true)
    const trip = canaries.inspectPresentedToken(minted.plaintext)
    expect(trip.tripped).toBe(true)
    expect(trip.record?.triggeredCount).toBe(1)
    kv.close()

    const burn = evaluateSloErrorBudget({
      serviceName: 'openfarming-api',
      sloTargetPercent: 99.9,
      totalRequests: 1000,
      failedRequests: 25,
    })
    expect(burn.alertTier).toBe('fast_burn_page')
    expect(burn.burnRate).toBe(25)
  })
})
