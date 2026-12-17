import { describe, expect, test } from 'bun:test'
import { evaluateStepUpRequirement, stepUpRequiredResponse } from '../src/step-up'

describe('evaluateStepUpRequirement()', () => {
  const policy = {
    safetyBypassActions: ['emergency.halt'],
    protectedActions: ['security.disarm_away', 'security.release_legal_hold', 'security.edit_geofence'],
    maxAgeSeconds: 300,
    allowedFactors: ['passkey', 'totp'] as const,
  }

  test('always allows safety bypass actions with zero friction', () => {
    const decision = evaluateStepUpRequirement('emergency.halt', { userId: 1 }, policy)
    expect(decision.allowed).toBe(true)
    expect(decision.bypassedForSafety).toBe(true)
    expect(decision.requiresStepUp).toBe(false)
  })

  test('requires recent passkey or TOTP for protected actions and rejects stale or weak factors', () => {
    const now = new Date('2026-12-17T12:05:00.000Z')

    const freshPasskey = evaluateStepUpRequirement('security.disarm_away', {
      userId: 1,
      lastVerifiedAt: '2026-12-17T12:03:00.000Z',
      verifiedFactor: 'passkey',
    }, policy, now)
    expect(freshPasskey.allowed).toBe(true)

    const stalePasskey = evaluateStepUpRequirement('security.disarm_away', {
      userId: 1,
      lastVerifiedAt: '2026-12-17T11:50:00.000Z',
      verifiedFactor: 'passkey',
    }, policy, now)
    expect(stalePasskey.allowed).toBe(false)
    expect(stalePasskey.requiresStepUp).toBe(true)

    const wrongFactor = evaluateStepUpRequirement('security.release_legal_hold', {
      userId: 1,
      lastVerifiedAt: '2026-12-17T12:04:00.000Z',
      verifiedFactor: 'password',
    }, policy, now)
    expect(wrongFactor.allowed).toBe(false)
    expect(stepUpRequiredResponse(wrongFactor).status).toBe(428)
  })
})
