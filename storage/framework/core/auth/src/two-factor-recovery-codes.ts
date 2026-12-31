import { createHash, randomBytes } from 'node:crypto'
import { db, getDatabaseDialect, mutationCount, parseSqlDateTime } from '@stacksjs/database/runtime'
import { openSealed } from '@stacksjs/security'
import { RateLimiter } from './rate-limiter'
import { announceSecurityEvent } from './security-events'
import { disableTwoFactor, enableTwoFactor, getTwoFactorState, revokeTwoFactorChallenges, revokeTwoFactorRecoveryCodes, verifyTwoFactorLoginCode } from './two-factor'

const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const MAX_PENDING_SETUP_ATTEMPTS = 5
const MAX_TRACKED_PENDING_SECRETS = 4096
const pendingSetupAttempts = new Map<string, number>()

function pendingAttemptKey(userId: number, sealedSecret: string): string {
  return `${userId}:${digest(sealedSecret)}`
}

function recordPendingSetupFailure(key: string): number {
  const next = (pendingSetupAttempts.get(key) ?? 0) + 1
  pendingSetupAttempts.delete(key)
  pendingSetupAttempts.set(key, next)

  while (pendingSetupAttempts.size > MAX_TRACKED_PENDING_SECRETS) {
    const oldest = pendingSetupAttempts.keys().next().value
    if (oldest === undefined) break

    pendingSetupAttempts.delete(oldest)
  }

  return next
}

/** Serialize factor changes with password recovery and completed login. */
async function withOwner<T>(userId: number, work: () => Promise<T>): Promise<T> {
  return db.transaction(async () => {
    let owner = db.primary.selectFrom('users').where('id', '=', userId).select('id')
    if (getDatabaseDialect() !== 'sqlite') owner = owner.lockForUpdate()
    if (!await owner.executeTakeFirst()) throw new Error('Account no longer exists')

    return work()
  })
}

/** Return plaintext once. Only hashes and the current factor version persist. */
export async function generateTwoFactorRecoveryCodes(userId: number): Promise<string[]> {
  return withOwner(userId, async () => {
    const factor = await getTwoFactorState(userId)
    if (!factor.enabled || !factor.secret) throw new Error('Two-factor authentication is not enabled')

    const codes = Array.from({ length: 10 }, () => randomBytes(16).toString('hex'))
    await revokeTwoFactorRecoveryCodes(userId)
    await db.insertInto('two_factor_recovery_codes').values(codes.map(code => ({
      user_id: userId, code_hash: digest(code), secret_digest: digest(factor.secret!),
    }))).execute()
    return codes.map(code => code.match(/.{8}/g)!.join('-'))
  })
}

export async function remainingTwoFactorRecoveryCodes(userId: number): Promise<number> {
  const factor = await getTwoFactorState(userId)
  if (!factor.enabled || !factor.secret) return 0

  return (await db.primary.selectFrom('two_factor_recovery_codes').select('code_hash')
    .where('user_id', '=', userId).where('secret_digest', '=', digest(factor.secret)).execute()).length
}

/** A recovery code is another second factor, with the same account lockout. */
export async function verifyTwoFactorRecoveryCode(userId: number, value: string): Promise<boolean> {
  const rateKey = `2fa:${userId}`
  await RateLimiter.validateAttempt(rateKey, () => announceSecurityEvent('user:login-failed', { id: userId, email: null, reason: 'locked' }))
  const code = value.replace(/[\s-]/g, '').toLowerCase()
  const verified = /^[a-f0-9]{32}$/.test(code) && await withOwner(userId, async () => {
    const factor = await getTwoFactorState(userId)
    if (!factor.enabled || !factor.secret) return false

    const claimed = await db.deleteFrom('two_factor_recovery_codes').where('user_id', '=', userId)
      .where('code_hash', '=', digest(code)).where('secret_digest', '=', digest(factor.secret)).execute()
    return mutationCount(claimed) === 1
  })

  if (verified) {
    await RateLimiter.resetAttempts(rateKey)
  }
  else {
    await RateLimiter.recordFailedAttempt(rateKey)
    announceSecurityEvent('user:login-failed', { id: userId, email: null, reason: 'invalid-two-factor-code' })
  }

  return verified
}

/**
 * The six digits of an authenticator code, as typed or pasted, or null when
 * the credential is not one (a recovery code).
 *
 * Authenticator apps show `123 456`, and pasted codes often carry a trailing
 * space. Matching the raw string sent those to the recovery-code path, which
 * rejected a correct code and counted it as a failed attempt.
 */
export function totpDigits(code: string): string | null {
  const compact = String(code ?? '').replace(/[\s-]/g, '')
  return /^\d{6}$/.test(compact) ? compact : null
}

export async function verifyTwoFactorCredential(userId: number, code: string): Promise<boolean> {
  const digits = totpDigits(code)
  return digits !== null ? verifyTwoFactorLoginCode(userId, digits) : verifyTwoFactorRecoveryCode(userId, code)
}

/** Management operations require fresh proof of the current factor. */
export async function disableTwoFactorWithCode(userId: number, code: string): Promise<boolean> {
  return withOwner(userId, async () => {
    if (!await verifyTwoFactorCredential(userId, code)) return false

    await disableTwoFactor(userId)
    return true
  })
}

export async function regenerateTwoFactorRecoveryCodes(userId: number, code: string): Promise<string[] | null> {
  return withOwner(userId, async () => {
    if (!await verifyTwoFactorCredential(userId, code)) return null

    return generateTwoFactorRecoveryCodes(userId)
  })
}

export type TwoFactorSetupResult = { enabled: true, recoveryCodes: string[] } | { enabled: false, reason: 'missing' | 'invalid' | 'already_enabled' }

/** A mistyped setup code keeps the same QR usable up to the attempt cap; promotion and backup codes commit together. */
export async function confirmTwoFactorSetup(userId: number, code: string): Promise<TwoFactorSetupResult> {
  const rateKey = `2fa:setup:${userId}`
  await RateLimiter.validateAttempt(rateKey)
  const result = await withOwner<TwoFactorSetupResult>(userId, async () => {
    if ((await getTwoFactorState(userId)).enabled) return { enabled: false, reason: 'already_enabled' }

    const pending = await db.primary.selectFrom('two_factor_pending_secrets').select(['secret', 'expires_at'])
      .where('user_id', '=', userId).executeTakeFirst()
    if (!pending || (parseSqlDateTime(pending.expires_at)?.getTime() ?? 0) <= Date.now()) return { enabled: false, reason: 'missing' }

    const sealedSecret = String(pending.secret)
    const attemptKey = pendingAttemptKey(userId, sealedSecret)

    if (!await enableTwoFactor(userId, await openSealed(sealedSecret), code)) {
      const failures = recordPendingSetupFailure(attemptKey)

      if (failures >= MAX_PENDING_SETUP_ATTEMPTS) {
        pendingSetupAttempts.delete(attemptKey)
        await db.deleteFrom('two_factor_pending_secrets').where('user_id', '=', userId).execute()
      }

      return { enabled: false, reason: 'invalid' }
    }

    pendingSetupAttempts.delete(attemptKey)
    const recoveryCodes = await generateTwoFactorRecoveryCodes(userId)
    await db.deleteFrom('two_factor_pending_secrets').where('user_id', '=', userId).execute()
    await revokeTwoFactorChallenges(userId)
    return { enabled: true, recoveryCodes }
  })
  if (result.enabled) await RateLimiter.resetAttempts(rateKey)
  else if (result.reason === 'invalid') await RateLimiter.recordFailedAttempt(rateKey)
  return result
}
