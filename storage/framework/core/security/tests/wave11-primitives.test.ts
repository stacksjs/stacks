import { describe, expect, it } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import {
  createFeatureGateManager,
  createPersistentTokenBucket,
  createSignedExportEnvelope,
  createSqliteKvStore,
  createWebhookIdempotencyGuard,
  evaluateProductionSecurityPosture,
  maskEmailAddress,
  maskIban,
  maskLicensePlate,
  maskPiiInText,
  verifySignedExportEnvelope,
} from '../src/index'

describe('Wave 11 Stacks Core Security Primitives', () => {
  it('deduplicates inbound webhooks and queues/acks dead letters cleanly', () => {
    const kv = createSqliteKvStore(':memory:')
    const guard = createWebhookIdempotencyGuard(kv)
    expect(guard.claimDelivery('del-100')).toBe(true)
    expect(guard.claimDelivery('del-100')).toBe(false)

    const dlq = guard.enqueueDeadLetter({ deliveryId: 'del-101', tenantId: 'farm-7', topic: 'sensor.alert', payload: { ok: false }, error: 'timeout' })
    expect(dlq.attempts).toBe(1)
    expect(guard.listDeadLetters('farm-7')).toHaveLength(1)
    expect(guard.ackDeadLetter('farm-7', 'del-101')).toBe(true)
    expect(guard.listDeadLetters('farm-7')).toHaveLength(0)
    kv.close()
  })

  it('masks PII deterministically, evaluates feature kill-switches, and checks production posture', () => {
    expect(maskEmailAddress('farmer@hofgut.de')).toBe('f***r@hofgut.de')
    expect(maskIban('DE89 3704 0044 0532 0130 00')).toBe('DE89****3000')
    expect(maskLicensePlate('M-AB 1234')).toBe('M-***')
    expect(maskLicensePlate('ABC1234')).toBe('AB-***')
    const masked = maskPiiInText('Contact anna@hof.de or IBAN DE89370400440532013000')
    expect(masked).not.toContain('anna@hof.de')
    expect(masked).not.toContain('053201')

    const kv = createSqliteKvStore(':memory:')
    const gates = createFeatureGateManager(kv)
    gates.setPolicy('autonomous_herding', { defaultEnabled: true, rolloutPercent: 100 })
    expect(gates.isEnabled('autonomous_herding', 42).enabled).toBe(true)
    gates.setTenantOverride('autonomous_herding', 42, false)
    expect(gates.isEnabled('autonomous_herding', 42).enabled).toBe(false)
    gates.triggerKillSwitch('autonomous_herding', true)
    expect(gates.isEnabled('autonomous_herding', 99).reason).toBe('global_kill_switch')

    // Raising a rollout never takes tenants out, and a feature that is off
    // stays off whatever its rollout says.
    const tenants = Array.from({ length: 200 }, (_, i) => `tenant_${i}`)
    gates.setPolicy('drip', { defaultEnabled: true, rolloutPercent: 50 })
    const atHalf = tenants.filter(t => gates.isEnabled('drip', t).enabled)
    gates.setPolicy('drip', { rolloutPercent: 99 })
    const atMost = tenants.filter(t => gates.isEnabled('drip', t).enabled)
    gates.setPolicy('drip', { rolloutPercent: 100 })
    expect(atHalf.every(t => atMost.includes(t))).toBe(true)
    expect(tenants.every(t => gates.isEnabled('drip', t).enabled)).toBe(true)
    gates.setPolicy('dark', { defaultEnabled: false, rolloutPercent: 99 })
    expect(tenants.some(t => gates.isEnabled('dark', t).enabled)).toBe(false)
    // A tenant id that is also an object-prototype name is not an override.
    expect(gates.isEnabled('dark', 'toString')).toEqual({ enabled: false, reason: 'policy_default' })

    const bucket = createPersistentTokenBucket(kv)
    expect(bucket.take('dock-1', { capacity: 2, refillPerSecond: 0.5 }, 1000).allowed).toBe(true)
    expect(bucket.take('dock-1', { capacity: 2, refillPerSecond: 0.5 }, 1000).allowed).toBe(true)
    expect(bucket.take('dock-1', { capacity: 2, refillPerSecond: 0.5 }, 1000).allowed).toBe(false)
    expect(bucket.take('dock-1', { capacity: 2, refillPerSecond: 0.5 }, 3500).allowed).toBe(true)
    kv.close()

    const badProd = evaluateProductionSecurityPosture({
      nodeEnv: 'production',
      appDebug: true,
      appKey: 'short',
      firewallEnabled: false,
      corsAllowCredentials: true,
      corsOrigins: ['*'],
    })
    expect(badProd.passed).toBe(false)
    expect(badProd.criticalCount).toBe(4)
  })

  it('signs and verifies Ed25519 export envelopes and catches tampering', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const priv = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

    const env = createSignedExportEnvelope({
      exportKind: 'recall_manifest',
      filename: 'lot-recall.csv',
      contentType: 'text/csv',
      content: 'lot,customer\nWW-1,Bakery A\n',
      keyId: 'of-export-2026',
      privateKeyPem: priv,
    })
    expect(verifySignedExportEnvelope(env, pub).valid).toBe(true)
    expect(verifySignedExportEnvelope({ ...env, content: 'tampered' }, pub).valid).toBe(false)
  })
})
