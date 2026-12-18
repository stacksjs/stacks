import { describe, expect, it } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import {
  aggregateCspViolations,
  createDeviceEnrollmentManager,
  createLotTraceabilityChain,
  createPersistentNonceStore,
  createPersistentSseRingBuffer,
  createSqliteKvStore,
  createTenantAuditFeed,
  maskIpAddress,
  parseCspViolationReports,
  signDevicePayload,
  signEnrollmentChallenge,
} from '../src/index'

describe('Wave 8 Stacks Core Security Primitives', () => {
  it('enforces single-use persistent anti-replay nonces with TTL expiry', () => {
    const kv = createSqliteKvStore(':memory:')
    const store = createPersistentNonceStore(kv)
    const now = 1_700_000_000_000
    expect(store.consume('nonce-001', now + 60_000, now)).toBe(true)
    expect(store.consume('nonce-001', now + 60_000, now + 1000)).toBe(false)
    expect(store.has('nonce-001', now + 1000)).toBe(true)
    expect(store.consume('nonce-001', now + 120_000, now + 65_000)).toBe(true)
    kv.close()
  })

  it('persists SSE ring buffers for crash-safe Last-Event-ID reconnect replay', () => {
    const kv = createSqliteKvStore(':memory:')
    const ring = createPersistentSseRingBuffer(kv, { maxEventsPerTenant: 5 })
    const e1 = ring.append(42, 'security.alert', { tier: 3 }, 1000)
    const e2 = ring.append(42, 'fleet.halt', { reason: 'storm' }, 2000)
    const e3 = ring.append(42, 'herding.done', { herdId: 7 }, 3000)

    const replayed = ring.replayAfter(42, e1.id, 4000)
    expect(replayed.map(e => e.id)).toEqual([e2.id, e3.id])
    expect(ring.list(99, 4000)).toEqual([])
    kv.close()
  })

  it('enrolls edge hardware via single-use bootstrap token, pins Ed25519 key, rotates with grace window, and revokes', () => {
    const kv = createSqliteKvStore(':memory:')
    const mgr = createDeviceEnrollmentManager(kv, { tokenPrefix: 'of_boot_' })
    const key1 = generateKeyPairSync('ed25519')
    const key2 = generateKeyPairSync('ed25519')
    const pub1 = key1.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const priv1 = key1.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pub2 = key2.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const priv2 = key2.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

    const boot = mgr.issueBootstrapToken(7, 'dock_v2', 'North Dock', 600, 1000)
    expect(boot.token.startsWith('of_boot_')).toBe(true)

    const sig = signEnrollmentChallenge(boot.token, 'dock-07', priv1)
    const enrolled = mgr.enrollDevice({
      bootstrapToken: boot.token,
      deviceId: 'dock-07',
      publicKeyPem: pub1,
      challengeSignatureBase64Url: sig,
    }, 2000)
    expect(enrolled.ok).toBe(true)

    // Bootstrap token must be single-use.
    const replay = mgr.enrollDevice({
      bootstrapToken: boot.token,
      deviceId: 'dock-07-clone',
      publicKeyPem: pub1,
      challengeSignatureBase64Url: signEnrollmentChallenge(boot.token, 'dock-07-clone', priv1),
    }, 3000)
    expect(replay.ok).toBe(false)

    // Rotate key with 10-minute grace window: both old and new signatures verify during grace.
    const rotated = mgr.rotateDeviceKey('dock-07', pub2, 600, 4000)
    expect(rotated.ok).toBe(true)
    const oldSig = signDevicePayload('telemetry:v1', priv1)
    const newSig = signDevicePayload('telemetry:v1', priv2)
    expect(mgr.verifyDeviceSignature('dock-07', 'telemetry:v1', newSig, 5000).valid).toBe(true)
    expect(mgr.verifyDeviceSignature('dock-07', 'telemetry:v1', oldSig, 5000).usedGraceKey).toBe(true)
    expect(mgr.verifyDeviceSignature('dock-07', 'telemetry:v1', oldSig, 700_000).valid).toBe(false)

    // Revocation immediately blocks both keys.
    expect(mgr.revokeDevice('dock-07', 6000)).toBe(true)
    expect(mgr.verifyDeviceSignature('dock-07', 'telemetry:v1', newSig, 7000).valid).toBe(false)
    kv.close()
  })

  it('parses CSP Level 2 + Reporting API v1 reports, strips query tokens, and aggregates cleanly', () => {
    const level2 = parseCspViolationReports({
      'csp-report': {
        'document-uri': 'https://openfarm.ing/rescue/abc?token=secret123',
        'blocked-uri': 'https://evil.example/script.js?k=999',
        'effective-directive': 'script-src',
        'disposition': 'report',
        'status-code': 200,
      },
    })
    expect(level2).toHaveLength(1)
    expect(level2[0].documentUri).toBe('https://openfarm.ing/rescue/abc')
    expect(level2[0].blockedUri).toBe('https://evil.example/script.js')

    const v1 = parseCspViolationReports([
      {
        type: 'csp-violation',
        body: {
          documentURL: 'https://openfarm.ing/dashboard',
          blockedURL: 'https://evil.example/script.js',
          effectiveDirective: 'script-src',
          disposition: 'report',
        },
      },
    ])
    const summary = aggregateCspViolations([...level2, ...v1])
    expect(summary).toHaveLength(1)
    expect(summary[0].count).toBe(2)
  })

  it('verifies only the retained audit window and reports the last lot event', () => {
    const kv = createSqliteKvStore(':memory:')
    try {
      const audit = createTenantAuditFeed(kv, { maxEntriesPerTenant: 20 })
      for (let i = 0; i < 21; i++)
        audit.record(12, { actor: 'operator', action: 'receive', target: String(i) })
      expect(audit.list(12).at(-1)?.seq).toBe(2)
      expect(audit.verifyChain(12)).toEqual({ valid: true, count: 20 })

      const lots = createLotTraceabilityChain(kv)
      expect(lots.verifyLotChain(12, 'fresh')).toEqual({ valid: true, steps: 0, tipHash: null })
      lots.appendEvent(12, 'fresh', 'harvest', {})
      const last = lots.appendEvent(12, 'fresh', 'delivery', {})
      expect(lots.verifyLotChain(12, 'fresh').tipHash).toBe(last.eventHash)
      expect(lots.listLots(12)).toEqual([{ lotCode: 'FRESH', steps: 2, latestStage: 'delivery', tipHash: last.eventHash }])
    }
    finally {
      kv.close()
    }
  })

  it('records secret-scrubbed, hash-chained tenant audit feeds and lot traceability chains', () => {
    const kv = createSqliteKvStore(':memory:')
    const audit = createTenantAuditFeed(kv)
    const e1 = audit.record(12, {
      actor: 'farmer@hof.de',
      action: 'api_key.create',
      target: 'edge-dock',
      ip: '198.51.100.42',
      metadata: { token: 'of_live_abcdefghijklmnop', note: 'Created dock key' },
    })
    expect(e1.ipMasked).toBe('198.51.100.0/24')
    expect(maskIpAddress('2001:db8:85a3::8a2e:370:7334')).toBe('2001:db8:85a3::/48')
    expect(e1.metadata.token).toBe('[REDACTED]')
    audit.record(12, { actor: 'farmer@hof.de', action: 'emergency.halt', target: 'fleet' })
    expect(audit.verifyChain(12)).toEqual({ valid: true, count: 2 })

    const lots = createLotTraceabilityChain(kv)
    lots.appendEvent(12, 'WW-2026-F04', 'harvest', { tonnes: 42.5, phiCleared: true })
    lots.appendEvent(12, 'WW-2026-F04', 'silo_intake', { siloId: 'SILO-2', moisturePct: 13.8 })
    const check = lots.verifyLotChain(12, 'WW-2026-F04')
    expect(check.valid).toBe(true)
    expect(check.steps).toBe(2)
    expect(lots.listLots(12)).toHaveLength(1)
    kv.close()
  })
})
