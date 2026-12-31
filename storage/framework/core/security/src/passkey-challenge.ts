import type { SqliteKvStore } from './sqlite-store'
import { randomBytes } from 'node:crypto'

/**
 * WebAuthn / Passkey Challenge Lifecycle & Sign-Count Clone Guard backed by `SqliteKvStore`.
 *
 * Issues single-use 32-byte cryptographic challenges with short TTLs, verifies
 * origin and RP ID binding, and detects cloned hardware authenticators when
 * a non-zero signCount fails to strictly increase.
 */

export interface PasskeyChallengeRecord {
  challenge: string
  userId: string
  ceremony: 'registration' | 'authentication'
  rpId: string
  expectedOrigin: string
  expiresAt: string
}

export function createPasskeyChallengeManager(
  kv: SqliteKvStore,
  options: { namespace?: string } = {},
) {
  const namespace = options.namespace ?? 'webauthn_challenges'

  return {
    issueChallenge(input: {
      userId: string | number
      ceremony: 'registration' | 'authentication'
      rpId: string
      expectedOrigin: string
      ttlSeconds?: number
      nowMs?: number
    }): PasskeyChallengeRecord {
      const nowMs = input.nowMs ?? Date.now()
      const ttl = Math.max(30, Math.min(600, Math.floor(input.ttlSeconds ?? 180)))
      const challenge = randomBytes(32).toString('base64url')
      const record: PasskeyChallengeRecord = {
        challenge,
        userId: String(input.userId),
        ceremony: input.ceremony,
        rpId: input.rpId.trim().toLowerCase(),
        expectedOrigin: input.expectedOrigin.trim().replace(/\/+$/, '').toLowerCase(),
        expiresAt: new Date(nowMs + ttl * 1000).toISOString(),
      }
      kv.set(namespace, challenge, record, ttl, nowMs)
      return record
    },

    consumeAndVerifyClientData(input: {
      challenge: string
      origin: string
      ceremony: 'registration' | 'authentication'
      rpId?: string
      expectedUserId?: string | number
      nowMs?: number
    }): { valid: boolean, record?: PasskeyChallengeRecord, reason?: string } {
      const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now()
      const clean = input.challenge.trim()
      if (!clean)
        return { valid: false, reason: 'challenge_missing_or_expired' }

      // Atomically take single-use challenge before verifying claims (multi-process safe).
      const rec = kv.take<PasskeyChallengeRecord>(namespace, clean, nowMs)
      if (!rec)
        return { valid: false, reason: 'challenge_missing_or_expired' }

      if (rec.ceremony !== input.ceremony)
        return { valid: false, reason: 'ceremony_mismatch' }
      if (input.expectedUserId !== undefined && rec.userId !== String(input.expectedUserId))
        return { valid: false, reason: 'user_id_mismatch' }

      const normOrigin = input.origin.trim().replace(/\/+$/, '').toLowerCase()
      if (normOrigin !== rec.expectedOrigin)
        return { valid: false, reason: 'origin_mismatch' }
      if (input.rpId && input.rpId.trim().toLowerCase() !== rec.rpId)
        return { valid: false, reason: 'rp_id_mismatch' }

      return { valid: true, record: rec }
    },
  }
}

export function verifyAuthenticatorSignCount(previousCount: number, newCount: number): {
  valid: boolean
  possibleCloneDetected: boolean
} {
  if (
    !Number.isSafeInteger(previousCount) || previousCount < 0
    || !Number.isSafeInteger(newCount) || newCount < 0
  ) {
    return { valid: false, possibleCloneDetected: true }
  }
  if (previousCount === 0 && newCount === 0)
    return { valid: true, possibleCloneDetected: false }
  if (newCount > previousCount)
    return { valid: true, possibleCloneDetected: false }
  return { valid: false, possibleCloneDetected: true }
}
