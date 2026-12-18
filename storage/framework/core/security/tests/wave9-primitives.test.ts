import { describe, expect, it } from 'bun:test'
import { Buffer } from 'node:buffer'
import { createHmac } from 'node:crypto'
import {
  auditCredentialFleetRotation,
  buildProblemDetails,
  computeIncidentSlaMetrics,
  createPersistentNonceStore,
  createSqliteKvStore,
  detectBinaryMagic,
  evaluateDataResidencyExport,
  inspectUploadedBinary,
  problemJsonResponse,
  stripJpegExifMetadata,
  verifyInboundWebhookSignature,
} from '../src/index'

describe('Wave 9 Stacks Core Security Primitives', () => {
  it('sniffs magic bytes, blocks polyglot scripts, and strips JPEG EXIF APP1 metadata losslessly', () => {
    // Minimal JPEG with an APP1 EXIF segment containing GPS text, followed by SOS + EOI.
    const app1Body = Buffer.from('Exif\0\0GPS_HOME_48.62_12.18', 'latin1')
    const app1Len = app1Body.length + 2
    const jpegWithExif = Buffer.concat([
      Buffer.from([0xFF, 0xD8]), // SOI
      Buffer.from([0xFF, 0xE1, (app1Len >> 8) & 0xFF, app1Len & 0xFF]),
      app1Body,
      Buffer.from([0xFF, 0xDA, 0x00, 0x02, 0x11, 0x22, 0xFF, 0xD9]), // SOS + data + EOI
    ])

    expect(detectBinaryMagic(jpegWithExif)).toBe('jpeg')
    expect(inspectUploadedBinary(jpegWithExif).allowed).toBe(true)

    const stripped = stripJpegExifMetadata(jpegWithExif)
    expect(stripped.strippedSegments).toBe(1)
    const embedded = new Uint8Array(jpegWithExif.length + 7)
    embedded.set(jpegWithExif, 3)
    expect(stripJpegExifMetadata(embedded.subarray(3, -4))).toEqual(stripped)
    expect(Buffer.from(stripped.bytes).toString('latin1')).not.toContain('GPS_HOME')
    expect(detectBinaryMagic(stripped.bytes)).toBe('jpeg')

    const polyglot = Buffer.concat([
      Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]),
      Buffer.from('<script>alert(1)</script>', 'utf8'),
    ])
    const verdict = inspectUploadedBinary(polyglot)
    expect(verdict.allowed).toBe(false)
    expect(verdict.polyglotScriptDetected).toBe(true)
  })

  it('builds secret-scrubbed RFC 9457 Problem Details responses and evaluates key-rotation SLAs', async () => {
    const problem = buildProblemDetails({
      status: 422,
      code: 'phi_lockout_active',
      title: 'Harvest blocked',
      detail: 'Bearer abcdefghijklmnopqrstuvwx failed validation',
      requestId: 'req_w9_001',
    })
    expect(problem.detail).toContain('[REDACTED_SECRET]')
    const res = problemJsonResponse({
      status: 403,
      code: 'forbidden',
      title: 'Forbidden',
      detail: 'Insufficient scope',
      requestId: 'req_w9_002',
    })
    expect(res.headers.get('content-type')).toContain('application/problem+json')
    expect(res.headers.get('x-request-id')).toBe('req_w9_002')

    const nowMs = Date.parse('2026-12-01T00:00:00Z')
    const rot = auditCredentialFleetRotation([
      { id: 'k1', label: 'Dock 1', kind: 'edge_ed25519', issuedOrRotatedAt: '2026-01-01T00:00:00Z' },
      { id: 'k2', label: 'Dock 2', kind: 'edge_ed25519', issuedOrRotatedAt: '2026-11-15T00:00:00Z' },
    ], nowMs)
    expect(rot.overdueCount).toBe(1)
    expect(rot.verdicts[1].status).toBe('healthy')
  })

  it('verifies dual-secret inbound webhooks with replay protection, checks EU data residency, and computes MTTA/MTTR', () => {
    const kv = createSqliteKvStore(':memory:')
    const nonces = createPersistentNonceStore(kv)
    const nowMs = 1_700_000_000_000
    const tsSec = Math.floor(nowMs / 1000)
    const rawBody = JSON.stringify({ event: 'sensor.alert' })
    const oldSecret = 'whsec_old_secret_123456'
    const newSecret = 'whsec_new_secret_999999'
    const sig = createHmac('sha256', oldSecret).update(`${tsSec}.${rawBody}`).digest('hex')

    const first = verifyInboundWebhookSignature({
      rawBody,
      signatureHeader: `v1=${sig}`,
      timestampHeader: String(tsSec),
      secrets: [newSecret, oldSecret],
      nonceStore: nonces,
      nowMs,
    })
    expect(first.valid).toBe(true)
    expect(first.matchedSecretIndex).toBe(1)

    // Replay must be rejected immediately.
    const replay = verifyInboundWebhookSignature({
      rawBody,
      signatureHeader: `v1=${sig}`,
      timestampHeader: String(tsSec),
      secrets: [newSecret, oldSecret],
      nonceStore: nonces,
      nowMs: nowMs + 5000,
    })
    expect(replay.valid).toBe(false)
    expect(replay.reason).toBe('replayed_webhook')
    kv.close()

    const blockedExport = evaluateDataResidencyExport({
      destinationRegion: 'us-east-1',
      payload: { farmId: 1, owner_email: 'farmer@hof.de' },
    })
    expect(blockedExport.allowed).toBe(false)
    expect(blockedExport.unredactedPiiFields).toContain('owner_email')

    const sla = computeIncidentSlaMetrics([
      {
        id: 1,
        severity: 'critical',
        createdAt: '2026-06-01T10:00:00Z',
        acknowledgedAt: '2026-06-01T10:20:00Z', // 20 min (> 15 min SLA breach)
        resolvedAt: '2026-06-01T11:00:00Z', // 60 min
      },
      {
        id: 2,
        severity: 'high',
        createdAt: '2026-06-01T12:00:00Z',
        acknowledgedAt: '2026-06-01T12:10:00Z',
      },
    ])
    expect(sla.mttaMinutes).toBe(15)
    expect(sla.mttrMinutes).toBe(60)
    expect(sla.ackSlaBreaches).toBe(1)
    expect(sla.openCount).toBe(1)
  })
})
