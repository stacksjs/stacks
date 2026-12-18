import { Buffer } from 'node:buffer'
import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'bun:test'
import {
  compilePermissionMatrix,
  computeClockDriftStats,
  createSignedReceipt,
  decryptEnvelopePayload,
  encryptEnvelopePayload,
  evaluatePermissionMatrix,
  validateCertificateChain,
  validateClockSkew,
  verifyConfigSchema,
  verifySignedReceipt,
} from '../src'

describe('Wave 20 Stacks Core Security Primitives', () => {
  it('performs AES-256-GCM envelope encryption/decryption with KEK/DEK separation and AAD binding', () => {
    const kek = 'master-kek-v1-secret-material-32bytes'
    const env = encryptEnvelopePayload('sensitive farm evidence manifest', kek, 'kek-2026-01', 'farm:42')
    expect(env.wrappedKey.kekId).toBe('kek-2026-01')

    const plain = decryptEnvelopePayload(env, kek, 'farm:42')
    expect(plain.toString('utf8')).toBe('sensitive farm evidence manifest')

    expect(() => decryptEnvelopePayload(env, kek, 'farm:99')).toThrow()
    expect(() => decryptEnvelopePayload(env, 'wrong-kek', 'farm:42')).toThrow()
  })

  it('validates clock skew bounds and summarizes RTC drift statistics', () => {
    const now = 1_700_000_000_000
    expect(validateClockSkew(now - 2_000, { nowMs: now }).valid).toBe(true)
    expect(validateClockSkew(now - 60_000, { nowMs: now, maxPastSkewMs: 30_000 }).direction).toBe('too_old')
    expect(validateClockSkew(now + 15_000, { nowMs: now, maxFutureSkewMs: 5_000 }).direction).toBe('too_far_future')

    const stats = computeClockDriftStats([120, -450, 6200, 300], 5_000)
    expect(stats.sampleCount).toBe(4)
    expect(stats.maxAbsSkewMs).toBe(6200)
    expect(stats.exceedsThreshold).toBe(true)
  })

  it('creates and verifies Ed25519 non-repudiation signed receipts', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

    const rcpt = createSignedReceipt({
      actor: 'farmer@openfarm.ing',
      action: 'herd_move.authorise',
      target: 'move:88',
      payload: Buffer.from('{"moveId":88,"head":42}'),
      privateKeyPem: privPem,
    })
    expect(verifySignedReceipt(rcpt, pubPem, '{"moveId":88,"head":42}').valid).toBe(true)
    expect(verifySignedReceipt(rcpt, pubPem, '{"moveId":88,"head":99}').valid).toBe(false)
  })

  it('evaluates RBAC permission matrices with wildcard allow and explicit deny precedence', () => {
    const matrix = compilePermissionMatrix([
      { role: 'co_manager', allow: ['security:*', 'fleet:read'], deny: ['security:legal_hold_release'] },
      { role: 'contractor', allow: ['prescriptions:read'] },
    ])
    expect(evaluatePermissionMatrix(matrix, ['co_manager'], 'security:mode_set').allowed).toBe(true)
    expect(evaluatePermissionMatrix(matrix, ['co_manager'], 'security:legal_hold_release').allowed).toBe(false)
    expect(evaluatePermissionMatrix(matrix, ['contractor'], 'fleet:read').allowed).toBe(false)
  })

  it('rejects malformed PEM certificates and enforces fail-closed config schema rules', () => {
    const badCert = validateCertificateChain({ leafCertPem: 'NOT_A_CERT' })
    expect(badCert.valid).toBe(false)

    const cfg = verifyConfigSchema(
      {
        APP_URL: 'http://insecure.local',
        APP_KEY: 'changeme',
        APP_ENV: 'staging',
      },
      [
        { key: 'APP_URL', required: true, requireHttps: true },
        { key: 'APP_KEY', required: true, minLength: 32, forbiddenValues: ['changeme', 'secret'] },
        { key: 'APP_ENV', required: true, allowedValues: ['production', 'development'] },
        { key: 'DB_ENCRYPTION_KEY', required: true },
      ],
    )
    expect(cfg.valid).toBe(false)
    expect(cfg.violations.length).toBe(5)
  })
})
