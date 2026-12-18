import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'bun:test'
import {
  buildFimBaseline,
  buildSriManifest,
  computeJwkThumbprint,
  computeSriIntegrity,
  createBloomRevocationFilter,
  createDpopProof,
  evaluateQuorumVotes,
  sanitizeLogLine,
  sanitizeLogRecord,
  verifyDpopProof,
  verifyFimBaseline,
  verifySriIntegrity,
} from '../src/index'

describe('Wave 16 Stacks Core Security Primitives', () => {
  it('creates and verifies RFC 9449 DPoP proofs and rejects token mismatch or jti replay', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pubJwk = publicKey.export({ format: 'jwk' }) as { kty: 'OKP', crv: 'Ed25519', x: string }
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const jkt = computeJwkThumbprint(pubJwk)
    const nowSec = 1_800_000_000

    const jwt = createDpopProof({
      htm: 'POST',
      htu: 'https://openfarm.ing/api/emergency/halt?farm=1',
      publicJwk: pubJwk,
      privateKeyPem: privPem,
      accessToken: 'of_live_token_abc',
      iatSec: nowSec,
    })

    const seenJti = new Set<string>()
    const ok = verifyDpopProof({
      proofJwt: jwt,
      expectedHtm: 'POST',
      expectedHtu: 'https://openfarm.ing/api/emergency/halt',
      accessToken: 'of_live_token_abc',
      expectedJkt: jkt,
      nowSec: nowSec + 10,
      seenJti,
    })
    expect(ok.valid).toBe(true)
    expect(ok.jkt).toBe(jkt)

    // Replay same jti must fail
    const replay = verifyDpopProof({
      proofJwt: jwt,
      expectedHtm: 'POST',
      expectedHtu: 'https://openfarm.ing/api/emergency/halt',
      accessToken: 'of_live_token_abc',
      expectedJkt: jkt,
      nowSec: nowSec + 15,
      seenJti,
    })
    expect(replay.valid).toBe(false)
    expect(replay.reason).toBe('dpop_jti_replay')

    // Wrong access token hash must fail
    const wrongTok = verifyDpopProof({
      proofJwt: jwt,
      expectedHtm: 'POST',
      expectedHtu: 'https://openfarm.ing/api/emergency/halt',
      accessToken: 'stolen_other_token',
      nowSec: nowSec + 10,
    })
    expect(wrongTok.valid).toBe(false)
    expect(wrongTok.reason).toBe('ath_access_token_mismatch')
  })

  it('builds and verifies W3C SRI manifests and compact Bloom revocation filters', () => {
    const manifest = buildSriManifest({ '/site.css': 'body{color:#111}', '/sw.js': 'self.skipWaiting()' }, 'sha384')
    expect(manifest.length).toBe(2)
    expect(verifySriIntegrity('body{color:#111}', manifest[0]!.integrity)).toBe(true)
    expect(verifySriIntegrity('body{color:#222}', manifest[0]!.integrity)).toBe(false)
    expect(computeSriIntegrity('abc', 'sha512')).toStartWith('sha512-')

    const bloom = createBloomRevocationFilter({ bitCount: 1024, hashCount: 4 })
    bloom.add('of_key_revoked_01')
    bloom.add('dock_stolen_99')
    const serialized = bloom.serializeBase64()
    const restored = createBloomRevocationFilter({ bitCount: 1024, hashCount: 4, initialBase64: serialized })
    expect(restored.mightContain('of_key_revoked_01')).toBe(true)
    expect(restored.mightContain('dock_stolen_99')).toBe(true)
    expect(restored.mightContain('of_key_clean_never_added')).toBe(false)
  })

  it('strips ANSI escapes and Unicode BiDi trojan overrides in logs, evaluates M-of-N quorum, and verifies FIM baselines', () => {
    const dirty = '\x1b[31mALERT\x1b[0m \u202Espoofed\r\nFAKE_LOG_LINE'
    const clean = sanitizeLogLine(dirty)
    expect(clean).not.toContain('\x1b')
    expect(clean).not.toContain('\u202E')
    expect(clean).not.toContain('\n')

    const rec = sanitizeLogRecord({ msg: dirty, nested: { ok: true } })
    expect(rec.msg).toBe(clean)

    const now = 1_800_000_000_000
    const consensus = evaluateQuorumVotes([
      { voterId: 'sensor-thermal', decision: 'approve', weight: 2, timestampMs: now - 5000 },
      { voterId: 'sensor-radar', decision: 'approve', weight: 1, timestampMs: now - 2000 },
      { voterId: 'sensor-stale', decision: 'reject', weight: 5, timestampMs: now - 600_000 },
    ], { requiredApproveWeight: 3, minDistinctVoters: 2, maxVoteAgeMs: 60_000, nowMs: now })
    expect(consensus.reached).toBe(true)
    expect(consensus.outcome).toBe('approved')
    expect(consensus.staleVotesIgnored).toBe(1)

    const base = buildFimBaseline({ 'config/security.ts': 'export default {}', 'routes/api.ts': 'route.get()' })
    expect(verifyFimBaseline(base, { 'config/security.ts': 'export default {}', 'routes/api.ts': 'route.get()' }).intact).toBe(true)
    const drift = verifyFimBaseline(base, { 'config/security.ts': 'export default { hacked: true }', 'routes/extra.ts': 'x' })
    expect(drift.intact).toBe(false)
    expect(drift.modified).toEqual(['config/security.ts'])
    expect(drift.added).toEqual(['routes/extra.ts'])
    expect(drift.deleted).toEqual(['routes/api.ts'])
  })
})
