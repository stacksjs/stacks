import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'bun:test'
import {
  addLaplaceNoise,
  buildCycloneDxSbom,
  createSecretLeaseManager,
  createSlsaAttestation,
  enforceKAnonymityBuckets,
  openAeadToken,
  safeGuardedFetch,
  sealAeadToken,
  verifySlsaAttestation,
} from '../src/index'

describe('Wave 17 Stacks Core Security Primitives', () => {
  it('generates CycloneDX 1.5 SBOMs and verifies Ed25519 SLSA v1.0 provenance attestations', () => {
    const sbom = buildCycloneDxSbom({
      name: 'openfarm.ing',
      version: '1.0.0',
      license: 'MIT',
      dependencies: { '@stacksjs/security': '^0.75.871', 'zod': '^3.24.0' },
    })
    expect(sbom.bomFormat).toBe('CycloneDX')
    expect(sbom.specVersion).toBe('1.5')
    expect(sbom.components.length).toBe(2)
    expect(sbom.components[0]!.purl).toContain('pkg:npm/%40stacksjs/security@0.75.871')

    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const firmware = Buffer.from('drone-fw-v2.4.1-binary')

    const att = createSlsaAttestation({
      artifactName: 'ofr1-fw-2.4.1.bin',
      artifactContent: firmware,
      builderId: 'https://github.com/theopenfarm/openfarm.ing/actions',
      sourceUri: 'https://github.com/theopenfarm/openfarm.ing',
      gitCommitSha: 'abcdef123456',
    }, privPem)

    expect(verifySlsaAttestation(att, pubPem, firmware).valid).toBe(true)
    expect(verifySlsaAttestation(att, pubPem, Buffer.from('tampered')).valid).toBe(false)
  })

  it('manages ephemeral secret leases with max-TTL and prefix revocation, and blocks SSRF redirect hops', async () => {
    const mgr = createSecretLeaseManager({ defaultTtlMs: 60_000, maxTtlMs: 120_000 })
    const now = 1_800_000_000_000
    const l1 = mgr.issueLease({ prefix: 'contractor/farm-7', subjectId: 'c1', scope: 'telemetry:write', nowMs: now })
    const l2 = mgr.issueLease({ prefix: 'contractor/farm-7', subjectId: 'c2', scope: 'telemetry:write', nowMs: now })
    expect(mgr.isLeaseValid(l1.leaseId, now + 1000)).toBe(true)
    expect(mgr.renewLease(l1.leaseId, 500_000, now + 50_000)?.expiresAtMs).toBe(now + 120_000)
    expect(mgr.revokeByPrefix('contractor/farm-7')).toBe(2)
    expect(mgr.isLeaseValid(l2.leaseId, now + 1000)).toBe(false)

    // Mock fetch returning 302 redirect to AWS IMDS 169.254.169.254
    const evilRedirectFetch = (async () => new Response(null, {
      status: 302,
      headers: { location: 'https://169.254.169.254/latest/meta-data/' },
    })) as unknown as typeof fetch

    await expect(
      safeGuardedFetch('https://hooks.example.de/start', {}, {
        resolveHost: async () => ['93.184.216.34'],
        fetchImpl: evilRedirectFetch,
      }),
    ).rejects.toThrow('SSRF blocked redirect hop')
  })

  it('enforces k-anonymity + differential privacy and seals/opens AES-256-GCM AEAD tokens', () => {
    const noisy = addLaplaceNoise(8.2, 0.5, 1.0, 0.25)
    expect(noisy).not.toBe(8.2)

    const buckets = enforceKAnonymityBuckets([
      { bucketKey: 'u0x8q', distinctContributorCount: 3, aggregateValue: 8.1 },
      { bucketKey: 'u0x8r', distinctContributorCount: 7, aggregateValue: 8.4 },
    ], { minK: 5 })
    expect(buckets[0]!.suppressed).toBe(true)
    expect(buckets[0]!.value).toBeNull()
    expect(buckets[1]!.suppressed).toBe(false)
    expect(buckets[1]!.value).toBe(8.4)

    const nowSec = 1_800_000_000
    const token = sealAeadToken({ farmId: 7, role: 'owner' }, 'super-secret-master-key', { aad: 'farm:7:session', ttlSeconds: 300, nowSec })
    expect(token).toStartWith('v4.local.')

    const opened = openAeadToken<{ farmId: number }>(token, 'super-secret-master-key', { aad: 'farm:7:session', nowSec: nowSec + 10 })
    expect(opened.valid).toBe(true)
    expect(opened.claims?.farmId).toBe(7)

    // Wrong AAD must fail authentication
    expect(openAeadToken(token, 'super-secret-master-key', { aad: 'farm:999:session', nowSec: nowSec + 10 }).valid).toBe(false)
    // Expired must fail
    expect(openAeadToken(token, 'super-secret-master-key', { aad: 'farm:7:session', nowSec: nowSec + 600 }).reason).toBe('expired')
  })
})
