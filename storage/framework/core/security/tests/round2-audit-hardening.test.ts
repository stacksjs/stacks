import { describe, expect, it } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { createBloomRevocationFilter } from '../src/bloom-revocation'
import { extractTrustedClientIp, ipMatchesCidr, parseCidr } from '../src/cidr-guard'
import { createCommitment, verifyCommitmentReveal } from '../src/commit-reveal'
import { evaluateEgressPolicy } from '../src/data-classification'
import { createDpopProof, verifyDpopProof } from '../src/dpop-proof'
import { signEntitlementToken, verifyEntitlementToken } from '../src/entitlement-token'
import { compareSemver, signFirmwareManifest, verifyFirmwareAttestation } from '../src/firmware-attestation'
import { createJitElevationManager } from '../src/jit-elevation'
import { inspectUploadedBinary, stripJpegExifMetadata } from '../src/magic-bytes'
import { buildMerkleTree, getMerkleProof, verifyMerkleProof } from '../src/merkle-proof'
import { verifyMtlsClientPin } from '../src/mtls-cert-pin'
import { scrubSecretsFromObject, scrubSecretsFromString } from '../src/secret-scanner'
import { combineShares, splitSecret } from '../src/shamir-split'
import { isBlockedSsrfIp } from '../src/ssrf-dns-guard'
import { createTenantQuotaGuard } from '../src/tenant-quota'

describe('Core @stacksjs/security Round 2 Hardening', () => {
  it('enforces Shamir threshold, integer IDs, valid hex, and max secret length', () => {
    expect(() => splitSecret('x'.repeat(100), 3, 2, 32)).toThrow()
    const shares = splitSecret('top-secret-key', 5, 3)
    expect(() => combineShares(shares.slice(0, 2))).toThrow(/threshold/i)
    expect(() => combineShares([
      { ...shares[0]!, id: 1.5 },
      shares[1]!,
      shares[2]!,
    ])).toThrow()
    expect(() => combineShares([
      { ...shares[0]!, dataHex: 'zzzz' },
      shares[1]!,
      shares[2]!,
    ])).toThrow()
    expect(combineShares(shares.slice(0, 3)).toString('utf8')).toBe('top-secret-key')
  })

  it('prevents Merkle odd-leaf duplication malleability and validates proof hex', () => {
    const t3 = buildMerkleTree(['a', 'b', 'c'])
    const t4 = buildMerkleTree(['a', 'b', 'c', 'c'])
    expect(t3.root).not.toBe(t4.root)

    for (let i = 0; i < 3; i++) {
      const proof = getMerkleProof(t3, i)
      expect(verifyMerkleProof(['a', 'b', 'c'][i]!, proof)).toBe(true)
    }
    const badProof = getMerkleProof(t3, 0)
    expect(verifyMerkleProof('a', { ...badProof, root: 'not-hex' })).toBe(false)
  })

  it('rejects CIDR trailing-slash wildcards, normalizes hex/expanded IPv4-mapped IPv6, and rejects malformed XFF hops', () => {
    expect(() => parseCidr('10.0.0.1/')).toThrow()
    expect(ipMatchesCidr('8.8.8.8', '10.0.0.1/')).toBe(false)
    expect(ipMatchesCidr('::ffff:7f00:1', '127.0.0.0/8')).toBe(true)
    expect(ipMatchesCidr('0:0:0:0:0:ffff:127.0.0.1', '127.0.0.0/8')).toBe(true)
    expect(extractTrustedClientIp('10.0.0.5', 'not-an-ip, 10.0.0.2', ['10.0.0.0/8'])).toBe('10.0.0.5')
  })

  it('canonicalizes commit-reveal object key order and enforces case-insensitive JIT self-approval block', () => {
    const c = createCommitment({ b: 2, a: 1 })
    expect(verifyCommitmentReveal(c.commitmentHex, c.saltHex, { a: 1, b: 2 })).toBe(true)

    const jit = createJitElevationManager()
    const g = jit.requestElevation({ actorId: 'Alice@Farm.de', scope: 'admin', reason: 'Emergency outage investigation' })
    expect(() => jit.approveElevation(g.id, 'alice@farm.de')).toThrow(/self-approved/i)
  })

  it('verifies entitlement header, expectedSubjectId, and requires hardwareId when expectedHardwareId is set', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const priv = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString()

    const token = signEntitlementToken({
      subjectId: 'farm:1',
      tier: 'pro',
      features: ['herding'],
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      issuer: 'openfarm',
    }, priv)

    expect(verifyEntitlementToken(token, pub, { expectedSubjectId: 'farm:2' }).reason).toBe('subject_mismatch')
    expect(verifyEntitlementToken(token, pub, { expectedHardwareId: 'dock-1' }).reason).toBe('hardware_mismatch')
    expect(verifyEntitlementToken(token, pub, { expectedSubjectId: 'farm:1' }).valid).toBe(true)
  })

  it('catches DLP leaks inside arrays, embedded emails, invalid maxAllowedLevel, and deep objects', () => {
    const res = evaluateEgressPolicy(
      { notes: ['Contact alice@farm.de', 'DE89370400440532013000'] },
      { destination: 'partner', maxAllowedLevel: 'public', allowRedaction: true },
    )
    expect(res.blockedPaths.length).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(res.redactedPayload)).not.toContain('alice@farm.de')
    expect(JSON.stringify(res.redactedPayload)).not.toContain('DE89370400440532013000')

    const badLevel = evaluateEgressPolicy(
      { private_key: 'secret' },
      { destination: 'ext', maxAllowedLevel: 'invalid' as any, allowRedaction: false },
    )
    expect(badLevel.allowed).toBe(false)
  })

  it('hardens DPoP private-key rejection, Bloom bounds, SemVer prereleases, EXIF fill bytes, PDF active content, mTLS expiry, quota NaN, SSRF IPv6, and secret depth limit', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubJwk = publicKey.export({ format: 'jwk' }) as { kty: 'OKP', crv: 'Ed25519', x: string }
    const goodProof = createDpopProof({ htm: 'POST', htu: 'https://openfarm.ing/api/test', publicJwk: pubJwk, privateKeyPem: privPem })
    expect(verifyDpopProof({ proofJwt: goodProof, expectedHtm: 'POST', expectedHtu: 'https://openfarm.ing/api/test' }).valid).toBe(true)

    const bloom = createBloomRevocationFilter({ bitCount: Number.POSITIVE_INFINITY, hashCount: 99 })
    expect(bloom.bitCount).toBeLessThanOrEqual(1_048_576)
    expect(bloom.hashCount).toBeLessThanOrEqual(8)

    expect(compareSemver('2.2.0-alpha.1', '2.2.0')).toBe(-1)
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const signed = signFirmwareManifest({
      deviceClass: 'dock_v2',
      version: 'v1.4.2+build9',
      artifactSha256: 'a'.repeat(64),
      sbomSha256: 'b'.repeat(64),
      releasedAt: new Date().toISOString(),
    }, privPem, 'k1')
    expect(verifyFirmwareAttestation(signed, pubPem, { revokedVersions: ['1.4.2'] }).approved).toBe(false)

    // JPEG with consecutive 0xFF fill bytes before APP1 EXIF marker
    const jpegWithFill = new Uint8Array([
      0xFF, 0xD8,
      0xFF, 0xFF, 0xE1, 0x00, 0x08, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
      0xFF, 0xD9,
    ])
    const stripped = stripJpegExifMetadata(jpegWithFill)
    expect(stripped.strippedSegments).toBe(1)

    const pdfJs = new TextEncoder().encode('%PDF-1.7\n<< /JavaScript (alert(1)) >>')
    expect(inspectUploadedBinary(pdfJs).allowed).toBe(false)

    expect(verifyMtlsClientPin(
      { fingerprintSha256: 'a'.repeat(64), notAfterIso: 'not-a-date' },
      { pinnedFingerprintsSha256: ['a'.repeat(64)] },
    ).valid).toBe(false)

    const quota = createTenantQuotaGuard({ api: { limit: 10, windowSeconds: 60 } })
    expect(() => quota.consume('t1', 'api', Number.NaN)).toThrow()

    expect(isBlockedSsrfIp('0:0:0:0:0:0:0:1').blocked).toBe(true)
    expect(isBlockedSsrfIp('0:0:0:0:0:ffff:127.0.0.1').blocked).toBe(true)
    expect(isBlockedSsrfIp('64:ff9b::127.0.0.1').blocked).toBe(true)
    expect(isBlockedSsrfIp('2130706433').blocked).toBe(true)

    expect(scrubSecretsFromString('of_canary_abcdefghijklm123')).toBe('[REDACTED_SECRET]')
    let deep: Record<string, unknown> = { secret: 'plain' }
    for (let i = 0; i < 15; i++) deep = { nested: deep }
    expect(JSON.stringify(scrubSecretsFromObject(deep))).toContain('[REDACTED_DEPTH_LIMIT]')
  })
})
