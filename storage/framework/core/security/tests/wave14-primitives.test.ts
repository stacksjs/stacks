import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'bun:test'
import {
  buildMerkleTree,
  buildSecurityTxt,
  createCommitment,
  createCredentialStuffingGuard,
  evaluateIpAccessPolicy,
  extractTrustedClientIp,
  getMerkleProof,
  hasEntitlementFeature,
  haversineDistanceKm,
  ipMatchesCidr,
  signEntitlementToken,
  validateSecurityTxt,
  verifyCommitmentReveal,
  verifyEntitlementToken,
  verifyMerkleProof,
} from '../src/index'

describe('Wave 14 Stacks Core Security Primitives', () => {
  it('builds SHA-256 Merkle trees and verifies O(log N) inclusion proofs', () => {
    const items = ['lot-1', 'lot-2', 'lot-3', 'lot-4', 'lot-5']
    const tree = buildMerkleTree(items)
    expect(tree.leafCount).toBe(5)
    expect(tree.root.length).toBe(64)

    for (let i = 0; i < items.length; i++) {
      const proof = getMerkleProof(tree, i)
      expect(verifyMerkleProof(items[i]!, proof)).toBe(true)
      expect(verifyMerkleProof('tampered', proof)).toBe(false)
    }
  })

  it('matches IPv4/IPv6 CIDRs, stops X-Forwarded-For spoofing, and evaluates allow/deny IP policies', () => {
    expect(ipMatchesCidr('10.20.30.40', '10.20.0.0/16')).toBe(true)
    expect(ipMatchesCidr('::ffff:192.168.1.9', '192.168.1.0/24')).toBe(true)
    expect(ipMatchesCidr('2001:db8:abcd::1', '2001:db8::/32')).toBe(true)

    // Attacker injects spoofed leftmost XFF, real client is 198.51.100.7 behind trusted proxy 10.0.0.5
    const realIp = extractTrustedClientIp('10.0.0.5', '1.1.1.1, 198.51.100.7', ['10.0.0.0/8'])
    expect(realIp).toBe('198.51.100.7')

    const denied = evaluateIpAccessPolicy('198.51.100.7', {
      allowCidrs: ['198.51.100.0/24'],
      denyCidrs: ['198.51.100.7/32'],
    })
    expect(denied.allowed).toBe(false)
    expect(denied.reason).toBe('denied_by_rule')
  })

  it('signs and verifies offline Ed25519 capability entitlements and detects hardware mismatch or expiry', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const now = 1_780_000_000_000

    const token = signEntitlementToken({
      subjectId: 'farm-7',
      hardwareId: 'dock-north-01',
      tier: 'enterprise',
      features: ['herding', 'night_thermal'],
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 30 * 86_400_000).toISOString(),
      issuer: 'openfarm.ing',
    }, privPem)

    const ok = verifyEntitlementToken(token, pubPem, { expectedHardwareId: 'dock-north-01', nowMs: now + 1000 })
    expect(ok.valid).toBe(true)
    expect(hasEntitlementFeature(ok.payload!, 'herding')).toBe(true)
    expect(hasEntitlementFeature(ok.payload!, 'spot_spray')).toBe(false)

    const wrongHw = verifyEntitlementToken(token, pubPem, { expectedHardwareId: 'dock-other', nowMs: now + 1000 })
    expect(wrongHw.valid).toBe(false)
    expect(wrongHw.reason).toBe('hardware_mismatch')

    const expired = verifyEntitlementToken(token, pubPem, { nowMs: now + 40 * 86_400_000 })
    expect(expired.valid).toBe(false)
    expect(expired.reason).toBe('expired')
  })

  it('detects password spraying, credential stuffing, and impossible-travel velocity spikes', () => {
    const guard = createCredentialStuffingGuard({ sprayDistinctAccountsThreshold: 3, stuffingDistinctIpsThreshold: 3 })
    const now = 1_780_000_000_000

    guard.recordAttempt({ ip: '203.0.113.9', accountId: 'u1', success: false, nowMs: now })
    guard.recordAttempt({ ip: '203.0.113.9', accountId: 'u2', success: false, nowMs: now + 1000 })
    const spray = guard.recordAttempt({ ip: '203.0.113.9', accountId: 'u3', success: false, nowMs: now + 2000 })
    expect(spray.passwordSprayDetected).toBe(true)

    // Berlin -> New York in 20 minutes
    expect(haversineDistanceKm({ lat: 52.52, lon: 13.4 }, { lat: 40.71, lon: -74.0 })).toBeGreaterThan(6000)
    guard.recordAttempt({ ip: '198.51.100.1', accountId: 'farmer-1', success: true, geo: { lat: 52.52, lon: 13.4 }, nowMs: now })
    const travel = guard.recordAttempt({
      ip: '198.51.100.99',
      accountId: 'farmer-1',
      success: true,
      geo: { lat: 40.71, lon: -74.0 },
      nowMs: now + 20 * 60_000,
    })
    expect(travel.impossibleTravelDetected).toBe(true)
    expect(travel.action).toBe('step_up_mfa')
  })

  it('builds and validates RFC 9116 security.txt and verifies cryptographic commit-reveal', () => {
    const now = Date.parse('2026-12-17T00:00:00Z')
    const txt = buildSecurityTxt({
      contacts: ['mailto:security@openfarm.ing'],
      expiresIso: '2027-11-30T23:59:59Z',
      canonical: 'https://openfarm.ing/.well-known/security.txt',
      preferredLanguages: ['en', 'de', 'nl'],
    })
    const res = validateSecurityTxt(txt, now)
    expect(res.valid).toBe(true)
    expect(res.warnings.length).toBe(0)

    const env = createCommitment({ mission: 'Kitzrettung-04', waypoints: 18 })
    expect(verifyCommitmentReveal(env.commitmentHex, env.saltHex, { mission: 'Kitzrettung-04', waypoints: 18 })).toBe(true)
    expect(verifyCommitmentReveal(env.commitmentHex, env.saltHex, { mission: 'Kitzrettung-04', waypoints: 19 })).toBe(false)
  })
})
