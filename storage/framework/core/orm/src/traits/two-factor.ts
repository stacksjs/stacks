import { loadOptionalPackage } from '../utils/optional-import'

// A code is valid for at most (2 * window + 1) time-steps. With the ts-auth
// defaults (step=30s, window=1) that's three 30s steps → ~90s of validity.
// The replay marker only needs to outlive that window.
const TWO_FACTOR_CODE_VALIDITY_SECONDS = 90

interface TwoFactorModelLike {
  id?: number | string
  get(key: string): unknown
  update(data: Record<string, unknown>): unknown
}

export function createTwoFactorMethods() {
  return {
    async generateTwoFactorForModel(model: TwoFactorModelLike): Promise<void> {
      const { generateTwoFactorSecret, sealTwoFactorSecret } = await loadOptionalPackage<typeof import('@stacksjs/auth')>('@stacksjs/auth')
      // Sealed at rest like every other path that stores one (stacksjs/stacks#3598).
      await model.update({ two_factor_secret: await sealTwoFactorSecret(generateTwoFactorSecret()) })
    },

    /**
     * Verify a submitted TOTP code for a model.
     *
     * Beyond the raw cryptographic check this adds the two protections a 2FA
     * verifier needs but the bare TOTP primitive lacks:
     *
     *  1. **Rate limiting.** Without a throttle, an attacker who already has
     *     the password can brute-force the ~1e6 code space. Verification is
     *     gated through the shared `RateLimiter` (5 attempts → 15-min lockout)
     *     under a per-identity, 2FA-specific key, and throws HTTP 429 on
     *     lockout — mirroring the password login paths.
     *
     *  2. **Replay protection.** A valid code stays valid for its whole ~90s
     *     window, so a captured/phished code could be replayed within it. The
     *     first acceptance records the consumed code in the cache keyed per
     *     identity; a second submission of the same code is rejected. Keyed on
     *     the code value (TOTP codes are distinct across adjacent steps) so it
     *     needs no schema column. If the cache backend is unavailable we fail
     *     open on replay only — the code was already cryptographically valid,
     *     and we don't want a cache outage to lock out legitimate logins.
     */
    async verifyTwoFactorCode(model: TwoFactorModelLike, code: string): Promise<boolean> {
      const storedTwoFactorSecret = model.get('two_factor_secret')
      if (typeof storedTwoFactorSecret !== 'string')
        return false
      // A sealed secret that does not open throws rather than failing quietly.
      const { openTwoFactorSecret, verifyTwoFactorCode, RateLimiter } = await loadOptionalPackage<typeof import('@stacksjs/auth')>('@stacksjs/auth')
      const modelTwoFactorSecret = await openTwoFactorSecret(storedTwoFactorSecret)

      // Stable per-identity key, distinct from the password-login limiter.
      const identity = String(model.id ?? model.get?.('id') ?? model.get?.('email') ?? storedTwoFactorSecret)
      const rlKey = `2fa:${identity}`

      if (await RateLimiter.isRateLimited(rlKey)) {
        const { HttpError } = await import('@stacksjs/error-handling/http-error')
        throw new HttpError(429, 'Too many verification attempts. Please try again later.')
      }

      const valid = await verifyTwoFactorCode(code, modelTwoFactorSecret)

      if (!valid) {
        await RateLimiter.recordFailedAttempt(rlKey)
        return false
      }

      // Replay guard: atomically claim the code for its validity window so
      // concurrent requests cannot pass a has()-then-set() TOCTOU race.
      try {
        const { cache } = await loadOptionalPackage<typeof import('@stacksjs/cache')>('@stacksjs/cache')
        const replayKey = `2fa:used:${identity}:${code}`
        const cacheWithAdd = cache as typeof cache & { add?: (key: string, value: string, ttl: number) => Promise<boolean> }
        const claimed = typeof cacheWithAdd.add === 'function'
          ? await cacheWithAdd.add(replayKey, '1', TWO_FACTOR_CODE_VALIDITY_SECONDS)
          : (!(await cache.has(replayKey)) && (await cache.set(replayKey, '1', TWO_FACTOR_CODE_VALIDITY_SECONDS), true))

        if (!claimed) {
          await RateLimiter.recordFailedAttempt(rlKey)
          return false
        }
      }
      catch {
        // Cache unavailable — fail open on replay only (see method docs).
      }

      await RateLimiter.resetAttempts(rlKey)
      return true
    },
  }
}
