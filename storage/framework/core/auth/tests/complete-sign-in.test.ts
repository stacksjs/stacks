import { describe, expect, it } from 'bun:test'
import { completeSignInForUser } from '../src/complete-sign-in'

describe('completeSignInForUser()', () => {
  it('returns a 2FA challenge instead of logging in when TOTP is enabled', async () => {
    let loginCalled = false
    const decision = await completeSignInForUser(42, {
      remember: true,
      deps: {
        resolveSessionPolicy: remember => ({ remembered: Boolean(remember) }),
        getTwoFactorState: async () => ({ enabled: true }),
        createTwoFactorChallenge: async (_id, opts) => `challenge:${opts?.remembered ? 'rem' : 'std'}`,
        passkeySignInRequired: async () => false,
        mfaEnrollmentPending: async () => false,
        passwordChangePending: async () => false,
        loginUsingId: async () => {
          loginCalled = true
          return null
        },
      },
    })

    expect(loginCalled).toBe(false)
    expect(decision).toEqual({
      kind: 'challenge',
      challengeToken: 'challenge:rem',
      remembered: true,
    })
  })

  it('refuses direct session issuance when passkey-only sign-in is required', async () => {
    let loginCalled = false
    const decision = await completeSignInForUser(42, {
      deps: {
        resolveSessionPolicy: remember => ({ remembered: Boolean(remember) }),
        getTwoFactorState: async () => ({ enabled: false }),
        passkeySignInRequired: async () => true,
        mfaEnrollmentPending: async () => false,
        passwordChangePending: async () => false,
        loginUsingId: async () => {
          loginCalled = true
          return null
        },
      },
    })

    expect(loginCalled).toBe(false)
    expect(decision).toEqual({ kind: 'passkey' })
  })

  it('issues a session and surfaces mfaEnrollmentRequired when second-factor gates pass', async () => {
    const decision = await completeSignInForUser(42, {
      deps: {
        resolveSessionPolicy: remember => ({ remembered: Boolean(remember) }),
        getTwoFactorState: async () => ({ enabled: false }),
        passkeySignInRequired: async () => false,
        mfaEnrollmentPending: async () => true,
        passwordChangePending: async () => true,
        loginUsingId: async (id) => ({
          user: { id, email: 'farmer@openfarm.ing', name: 'Farmer' } as any,
          token: 'tok-123' as any,
          expiresIn: 3600,
        }),
      },
    })

    expect(decision.kind).toBe('login')
    if (decision.kind === 'login') {
      expect(decision.result.token).toBe('tok-123')
      expect(decision.mfaEnrollmentRequired).toBe(true)
      expect(decision.passwordChangeRequired).toBe(true)
    }
  })

  it('fails closed on invalid user IDs', async () => {
    expect(await completeSignInForUser(0)).toEqual({ kind: 'failed' })
    expect(await completeSignInForUser(-5)).toEqual({ kind: 'failed' })
    expect(await completeSignInForUser(Number.NaN)).toEqual({ kind: 'failed' })
  })
})
