import { Buffer } from 'node:buffer'
import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'bun:test'
import {
  buildChunkedManifest,
  createAdaptiveShedder,
  createFormatPreservingToken,
  evaluateAttestationPolicy,
  evaluatePolicySunset,
  signDetachedJws,
  verifyChunkedManifest,
  verifyDetachedJws,
  verifyFormatPreservingToken,
} from '../src'

describe('Wave 19 Stacks Core Security Primitives', () => {
  it('signs and verifies RFC 7797 detached-payload Ed25519 JWS tokens', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const payload = Buffer.from('ISOXML_TASKDATA_BINARY_STREAM_12345')

    const jws = signDetachedJws(payload, privPem, { kid: 'dock-key-1', typ: 'application/isoxml' })
    expect(jws.split('.')[1]).toBe('')
    expect(verifyDetachedJws(jws, payload, pubPem).valid).toBe(true)
    expect(verifyDetachedJws(jws, Buffer.from('TAMPERED'), pubPem).valid).toBe(false)
  })

  it('adapts concurrency limit dynamically under healthy vs congested latency', () => {
    const shedder = createAdaptiveShedder({ minLimit: 2, maxLimit: 10, initialLimit: 4, targetLatencyMs: 50, ewmaAlpha: 0.5 })
    const g1 = shedder.tryAcquire()
    expect(g1.admitted).toBe(true)
    g1.release!(20, false)
    expect(shedder.snapshot().limit).toBe(5)

    // Simulate severe latency spike
    for (let i = 0; i < 4; i++) {
      const g = shedder.tryAcquire()
      if (g.admitted) g.release!(300, true)
    }
    expect(shedder.snapshot().limit).toBeLessThan(5)
  })

  it('produces deterministic format-preserving pseudonyms preserving structure and prefix', () => {
    const secret = 'holding-fpe-test-secret'
    const raw = 'DE-09-1234-5678'
    const token = createFormatPreservingToken(raw, secret, { preservePrefixLength: 6 })

    expect(token.startsWith('DE-09-')).toBe(true)
    expect(token.length).toBe(raw.length)
    expect(token[10]).toBe('-')
    expect(token).not.toBe(raw)
    expect(verifyFormatPreservingToken(raw, token, secret, { preservePrefixLength: 6 })).toBe(true)
    expect(verifyFormatPreservingToken('DE-09-9999-0000', token, secret, { preservePrefixLength: 6 })).toBe(false)
  })

  it('builds and verifies SHA-256 chunked file manifests and catches corrupted chunks', () => {
    const buf = Buffer.alloc(3000, 0x42)
    const manifest = buildChunkedManifest('orthomosaic.tif', buf, 1024)
    expect(manifest.chunkCount).toBe(3)

    const chunks = [buf.subarray(0, 1024), buf.subarray(1024, 2048), buf.subarray(2048)]
    expect(verifyChunkedManifest(manifest, chunks).valid).toBe(true)

    const badChunk = Buffer.from(chunks[1]!)
    badChunk[0] = 0xff
    const badRes = verifyChunkedManifest(manifest, [chunks[0]!, badChunk, chunks[2]!])
    expect(badRes.valid).toBe(false)
    expect(badRes.failedChunkIndices).toEqual([1])
  })

  it('evaluates RFC 8594 policy sunset phases and generates standard headers', () => {
    const rule = {
      policyId: 'eu-cra-reporting',
      title: 'EU CRA Mandatory Vulnerability Reporting',
      deprecationAt: '2026-06-01T00:00:00Z',
      enforceAt: '2026-09-11T00:00:00Z',
      sunsetAt: '2026-12-11T00:00:00Z',
      successorUrl: 'https://openfarm.ing/docs/guide/security',
    }
    const dep = evaluatePolicySunset(rule, Date.parse('2026-07-01T00:00:00Z'))
    expect(dep.phase).toBe('deprecated')
    expect(dep.shouldWarn).toBe(true)
    expect(dep.shouldBlock).toBe(false)
    expect(dep.headers.Sunset).toContain('2026')
    expect(dep.headers.Deprecation).toStartWith('@')

    const sun = evaluatePolicySunset(rule, Date.parse('2027-01-01T00:00:00Z'))
    expect(sun.phase).toBe('sunset')
    expect(sun.shouldBlock).toBe(true)
  })

  it('evaluates hardware and firmware attestation policies strictly', () => {
    const now = Date.now()
    const policy = {
      minFirmwareVersion: '2.4.0',
      allowedMeasurementsSha256: ['abc123def456'],
      requireSecureBoot: true,
      requireDebugPortLocked: true,
      maxAttestationAgeMs: 60_000,
    }
    const ok = evaluateAttestationPolicy({
      deviceId: 'dock-01',
      firmwareVersion: '2.5.1',
      measurementSha256: 'ABC123DEF456',
      secureBootEnabled: true,
      debugPortLocked: true,
      attestedAtMs: now - 5_000,
    }, policy, now)
    expect(ok.trusted).toBe(true)

    const bad = evaluateAttestationPolicy({
      deviceId: 'dock-02',
      firmwareVersion: '1.9.0',
      measurementSha256: 'deadbeef',
      secureBootEnabled: false,
      debugPortLocked: false,
      attestedAtMs: now - 120_000,
    }, policy, now)
    expect(bad.trusted).toBe(false)
    expect(bad.failures.length).toBe(5)
  })
})
