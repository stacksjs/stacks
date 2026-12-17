import { describe, expect, test } from 'bun:test'
import { hashAccessCode, verifyPrimaryOrDuressCode } from '../src/duress'
import {
  acknowledgeEscalation,
  createEscalationPlan,
  createInitialEscalationState,
  evaluateEscalationState,
} from '../src/escalation-ladder'
import {
  generateEd25519KeyPair,
  MemoryNonceReplayStore,
  signEnvelope,
  verifyEnvelope,
} from '../src/signed-envelope'

describe('signedEnvelope (Ed25519 + replay protection)', () => {
  test('signs, verifies, rejects tampering, expiry, wrong audience, and nonce replay', async () => {
    const keys = generateEd25519KeyPair()
    const now = new Date('2026-12-17T12:00:00.000Z')
    const store = new MemoryNonceReplayStore()

    const env = signEnvelope(
      { missionId: 42, farmId: 7, maxAltitudeM: 35 },
      keys.privateKeyPem,
      { keyId: 'dock-key-1', audience: 'openfarming:dock', subject: 'mission:42', ttlSeconds: 300, now },
    )

    const ok = await verifyEnvelope(env, keys.publicKeyPem, {
      expectedAudience: 'openfarming:dock',
      expectedSubject: 'mission:42',
      expectedKeyId: 'dock-key-1',
      now: new Date('2026-12-17T12:02:00.000Z'),
      nonceStore: store,
    })
    expect(ok.valid).toBe(true)
    expect(ok.payload).toEqual({ missionId: 42, farmId: 7, maxAltitudeM: 35 })

    // Replay with same nonce must fail
    const replay = await verifyEnvelope(env, keys.publicKeyPem, {
      expectedAudience: 'openfarming:dock',
      now: new Date('2026-12-17T12:02:10.000Z'),
      nonceStore: store,
    })
    expect(replay.valid).toBe(false)
    expect(replay.reason).toContain('replay')

    // Tampered payload must fail
    const tampered = await verifyEnvelope(
      { ...env, payload: { missionId: 42, farmId: 7, maxAltitudeM: 120 } },
      keys.publicKeyPem,
      { now: new Date('2026-12-17T12:01:00.000Z') },
    )
    expect(tampered.valid).toBe(false)

    // Expired envelope must fail
    const expired = await verifyEnvelope(env, keys.publicKeyPem, {
      now: new Date('2026-12-17T12:10:00.000Z'),
    })
    expect(expired.valid).toBe(false)
    expect(expired.reason).toContain('expired')

    // Audience mismatch must fail
    const wrongAud = await verifyEnvelope(env, keys.publicKeyPem, {
      expectedAudience: 'other:service',
      now: new Date('2026-12-17T12:01:00.000Z'),
    })
    expect(wrongAud.valid).toBe(false)
  })
})

describe('verifyPrimaryOrDuressCode()', () => {
  test('distinguishes primary, duress, and invalid codes safely', () => {
    const primaryHash = hashAccessCode('847291')
    const duressHash = hashAccessCode('911402')

    expect(verifyPrimaryOrDuressCode('847291', { primaryHash, duressHash }).matched).toBe('primary')
    expect(verifyPrimaryOrDuressCode('911402', { primaryHash, duressHash }).matched).toBe('duress')
    expect(verifyPrimaryOrDuressCode('000000', { primaryHash, duressHash }).matched).toBe('none')
    expect(verifyPrimaryOrDuressCode('911402', { primaryHash, duressHash: null }).matched).toBe('none')
  })
})

describe('escalationLadder()', () => {
  test('progresses across due rungs until acknowledged with cryptographic ACK receipt', () => {
    const start = new Date('2026-12-17T03:00:00.000Z')
    const plan = createEscalationPlan('inc-99', [
      { id: 'push', channel: 'critical_push', delaySeconds: 0, target: 'farmer-1', bypassQuietHours: true },
      { id: 'sms', channel: 'sms', delaySeconds: 45, target: '+491700000000' },
      { id: 'voice', channel: 'voice_call', delaySeconds: 90, target: '+491700000000' },
      { id: 'nsl', channel: 'control_room', delaySeconds: 210, target: 'vds-nsl-1' },
    ], start)

    let state = createInitialEscalationState('inc-99')

    const t0 = evaluateEscalationState(plan, state, start)
    expect(t0.dueSteps.map(s => s.id)).toEqual(['push'])
    expect(t0.completed).toBe(false)
    expect(t0.nextDueAt).toBe('2026-12-17T03:00:45.000Z')
    state = t0.nextState

    const t100 = evaluateEscalationState(plan, state, new Date('2026-12-17T03:01:40.000Z'))
    expect(t100.dueSteps.map(s => s.id)).toEqual(['sms', 'voice'])
    state = t100.nextState

    // Farmer acknowledges before control room rung fires
    state = acknowledgeEscalation(state, { actorId: 'farmer-1', channel: 'voice_call', now: new Date('2026-12-17T03:02:00.000Z') })
    expect(state.acknowledged?.receiptSha256).toHaveLength(64)

    const t300 = evaluateEscalationState(plan, state, new Date('2026-12-17T03:05:00.000Z'))
    expect(t300.dueSteps).toEqual([])
    expect(t300.completed).toBe(true)
  })
})
