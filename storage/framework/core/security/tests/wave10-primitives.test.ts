import { describe, expect, it } from 'bun:test'
import { createHash, generateKeyPairSync } from 'node:crypto'
import {
  buildBackupManifest,
  createPersistentRateLimiter,
  createSqliteKvStore,
  decryptWithKeyRing,
  encryptWithKeyRing,
  evaluateComplianceDeadlines,
  needsKeyRingReEncryption,
  planGfsBackupRetention,
  signFirmwareManifest,
  verifyBackupManifest,
  verifyFirmwareAttestation,
  verifySameOriginRequest,
} from '../src/index'

describe('Wave 10 Stacks Core Security Primitives', () => {
  it('enforces persistent SQLite sliding-window rate limits with X-RateLimit and Retry-After headers', () => {
    const kv = createSqliteKvStore(':memory:')
    const limiter = createPersistentRateLimiter(kv)
    const t0 = 1_700_000_000_000
    expect(limiter.consume('key:1', 2, 60, t0).allowed).toBe(true)
    expect(limiter.consume('key:1', 2, 60, t0 + 1000).remaining).toBe(0)
    const blocked = limiter.consume('key:1', 2, 60, t0 + 2000)
    expect(blocked.allowed).toBe(false)
    expect(blocked.headers['Retry-After']).toBeDefined()
    expect(limiter.consume('key:1', 2, 60, t0 + 62_000).allowed).toBe(true)
    kv.close()
  })

  it('verifies Ed25519 firmware attestation, blocks CVE-revoked versions, and rotates AES-256-GCM key rings cleanly', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const priv = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const digest = createHash('sha256').update('firmware-binary-v2.4.1').digest('hex')

    const manifest = signFirmwareManifest({
      deviceClass: 'dock_v2',
      version: '2.4.1',
      artifactSha256: digest,
      sbomSha256: digest,
      releasedAt: '2026-06-01T00:00:00Z',
    }, priv, 'fw-signing-2026')

    expect(verifyFirmwareAttestation(manifest, pub, { expectedDeviceClass: 'dock_v2', expectedArtifactSha256: digest, minVersion: '2.4.0' }).approved).toBe(true)
    expect(verifyFirmwareAttestation(manifest, pub, { revokedVersions: ['2.4.1'] }).approved).toBe(false)

    const ringV1 = { primaryKeyId: 'k1', keys: { k1: 'master-secret-v1-32bytes-padding!' } }
    const ct = encryptWithKeyRing('sensitive-farm-secret', ringV1, 'farm:7')
    const ringV2 = { primaryKeyId: 'k2', keys: { k1: 'master-secret-v1-32bytes-padding!', k2: 'master-secret-v2-32bytes-padding!' } }
    expect(needsKeyRingReEncryption(ct, 'k2')).toBe(true)
    const dec = decryptWithKeyRing(ct, ringV2, 'farm:7')
    expect(dec.plaintext).toBe('sensitive-farm-secret')
    expect(dec.kid).toBe('k1')
  })

  it('guards Fetch-Metadata same-origin requests, verifies GFS backup manifests, and evaluates compliance deadlines', () => {
    expect(verifySameOriginRequest({
      url: 'https://openfarm.ing/api/mode',
      headers: { 'sec-fetch-site': 'cross-site', 'origin': 'https://evil.example' },
    }).allowed).toBe(false)

    expect(verifySameOriginRequest({
      url: 'https://openfarm.ing/api/mode',
      headers: { cookie: 'stacks_session=abc' },
    }).allowed).toBe(false)

    expect(verifySameOriginRequest({
      url: 'https://openfarm.ing/api/mode',
      headers: { 'sec-fetch-site': 'same-origin', 'origin': 'https://openfarm.ing', 'cookie': 'stacks_session=abc' },
    }).allowed).toBe(true)

    const snap = {
      filename: 'backup-2026-06-10.sqlite',
      createdAt: '2026-06-10T02:00:00Z',
      byteLength: 4096,
      sha256: 'a'.repeat(64),
      integrityOk: true,
    }
    const manifest = buildBackupManifest('openfarming', snap)
    expect(verifyBackupManifest(manifest)).toBe(true)

    const gfs = planGfsBackupRetention([
      { ...snap, filename: 'd1', createdAt: '2026-06-10T02:00:00Z' },
      { ...snap, filename: 'd2', createdAt: '2026-06-09T02:00:00Z' },
      { ...snap, filename: 'd3', createdAt: '2026-06-08T02:00:00Z' },
      { ...snap, filename: 'd4', createdAt: '2026-05-01T02:00:00Z' },
    ], { keepDaily: 2, keepWeekly: 0, keepMonthly: 1 })
    expect(gfs.keep.map(s => s.filename)).toEqual(['d1', 'd2', 'd4'])
    expect(gfs.prune.map(s => s.filename)).toEqual(['d3'])

    const cal = evaluateComplianceDeadlines([
      { id: 'lease-1', title: 'North Lease Notice', category: 'lease', dueAt: '2026-06-20T00:00:00Z', noticeLeadDays: 10 },
      { id: 'permit-2', title: 'SORA Renewal', category: 'aviation', dueAt: '2026-08-30T00:00:00Z', noticeLeadDays: 0 },
    ], Date.parse('2026-06-12T00:00:00Z'))
    expect(cal.overdueCount).toBe(1)
    expect(cal.items[1].urgency).toBe('green')
  })
})
