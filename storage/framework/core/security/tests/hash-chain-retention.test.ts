import { describe, expect, it } from 'bun:test'
import {
  buildEvidenceManifest,
  createChainedRecord,
  GENESIS_CHAIN_HASH,
  sha256Hex,
  verifyChainedRecords,
  verifyEvidenceManifest,
} from '../src/hash-chain'
import { computeRetentionExpiry, createDeletionReceipt, isEligibleForPurge } from '../src/retention'

describe('hash-chain & evidence manifests', () => {
  it('links records deterministically and detects tampering or reordering', () => {
    const first = createChainedRecord({ action: 'incident.created', id: 1 }, GENESIS_CHAIN_HASH, new Date('2026-12-17T01:00:00Z'))
    const second = createChainedRecord({ action: 'incident.locked', id: 1 }, first.hash, new Date('2026-12-17T01:05:00Z'))
    const third = createChainedRecord({ action: 'incident.exported', id: 1 }, second.hash, new Date('2026-12-17T01:10:00Z'))

    expect(verifyChainedRecords([first, second, third], GENESIS_CHAIN_HASH)).toEqual({ valid: true })

    const tampered = { ...second, payload: { action: 'incident.tampered', id: 1 } }
    expect(verifyChainedRecords([first, tampered, third], GENESIS_CHAIN_HASH)).toEqual({ valid: false, brokenAtIndex: 1 })
    expect(verifyChainedRecords([first, third], GENESIS_CHAIN_HASH)).toEqual({ valid: false, brokenAtIndex: 1 })
  })

  it('builds and verifies signed tamper-evident evidence manifests', () => {
    const artifacts = [
      { path: 'clips/thermal-01.mp4', sha256: sha256Hex('thermal-bytes'), byteLength: 13, contentType: 'video/mp4' },
      { path: 'timeline.json', sha256: sha256Hex('{"ok":true}'), byteLength: 11, contentType: 'application/json' },
    ]
    const manifest = buildEvidenceManifest(artifacts, { farmId: 7, incidentId: 42 }, {
      signingSecret: 'farm-evidence-secret',
      now: new Date('2026-12-17T02:00:00Z'),
    })

    expect(verifyEvidenceManifest(manifest, 'farm-evidence-secret')).toBe(true)
    expect(verifyEvidenceManifest(manifest, 'wrong-secret')).toBe(false)

    const altered = { ...manifest, metadata: { farmId: 8, incidentId: 42 } }
    expect(verifyEvidenceManifest(altered, 'farm-evidence-secret')).toBe(false)
  })
})

describe('retention & legal hold', () => {
  it('computes retention expiry, respects legal hold, and produces deletion receipts', () => {
    const start = new Date('2026-12-17T00:00:00Z')
    const expiry = computeRetentionExpiry(start, 72)
    expect(expiry).toBe('2026-12-20T00:00:00.000Z')

    expect(isEligibleForPurge({ retentionExpiresAt: expiry, legalHold: false }, new Date('2026-12-19T23:59:59Z'))).toBe(false)
    expect(isEligibleForPurge({ retentionExpiresAt: expiry, legalHold: false }, new Date('2026-12-20T00:00:00Z'))).toBe(true)
    expect(isEligibleForPurge({ retentionExpiresAt: expiry, legalHold: true }, new Date('2027-01-01T00:00:00Z'))).toBe(false)

    const receipt = createDeletionReceipt({
      resourceType: 'security_incident',
      resourceId: 99,
      reason: 'ttl_expired',
      artifactCount: 3,
      purgedAt: new Date('2026-12-20T00:05:00Z'),
    })
    expect(receipt.payload.event).toBe('retention.purged')
    expect(verifyChainedRecords([receipt], GENESIS_CHAIN_HASH)).toEqual({ valid: true })
  })
})
