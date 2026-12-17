import type { AuthToken, TokenCreateOptions } from './tokens'
import type { UserModel } from './user'

export interface CompleteSignInOptions {
  /** Whether the user opted into a persistent ("remember me") session. */
  remember?: unknown
  /** Additional token issuance options forwarded to `Auth.loginUsingId`. */
  tokenOptions?: TokenCreateOptions & { recordSignIn?: boolean }
  /**
   * Optional dependency overrides for unit testing without hitting the DB.
   */
  deps?: CompleteSignInDeps
}

export interface CompleteSignInDeps {
  resolveSessionPolicy?: (remember?: unknown) => {
    remembered: boolean
    expiresInMinutes?: number
    withRefreshToken?: boolean
  }
  getTwoFactorState?: (userId: number) => Promise<{ enabled: boolean }>
  createTwoFactorChallenge?: (userId: number, options?: { remembered?: boolean }) => Promise<string>
  passkeySignInRequired?: (userId: number) => Promise<boolean>
  mfaEnrollmentPending?: (userId: number) => Promise<boolean>
  loginUsingId?: (
    userId: number,
    options?: TokenCreateOptions & { recordSignIn?: boolean },
  ) => Promise<{ user: UserModel, token: AuthToken, refreshToken?: string, expiresIn?: number } | null>
}

export type CompleteSignInDecision
  = | { kind: 'challenge', challengeToken: string, remembered: boolean }
    | { kind: 'passkey' }
    | {
      kind: 'login'
      result: { user: UserModel, token: AuthToken, refreshToken?: string, expiresIn?: number }
      mfaEnrollmentRequired: boolean
      remembered: boolean
    }
    | { kind: 'failed' }

/**
 * Policy-enforcing sign-in finalizer for password, OAuth/social, magic-link,
 * and session-handoff flows.
 *
 * Always checks TOTP 2FA challenges, passkey-only requirements, and pending
 * MFA enrollment before calling `Auth.loginUsingId()`, preventing custom
 * social or secondary login actions from silently bypassing second factors.
 */
export async function completeSignInForUser(
  userId: number,
  options: CompleteSignInOptions = {},
): Promise<CompleteSignInDecision> {
  if (!Number.isSafeInteger(userId) || userId <= 0)
    return { kind: 'failed' }

  const deps = options.deps ?? {}
  const resolvePolicy = deps.resolveSessionPolicy
    ?? (await import('./browser-session')).resolveBrowserSessionPolicy
  const policy = resolvePolicy(options.remember)

  const checkTwoFactor = deps.getTwoFactorState
    ?? (await import('./two-factor')).getTwoFactorState
  const { enabled: twoFactorEnabled } = await checkTwoFactor(userId)
  if (twoFactorEnabled) {
    const issueChallenge = deps.createTwoFactorChallenge
      ?? (await import('./two-factor')).createTwoFactorChallenge
    const challengeToken = await issueChallenge(userId, { remembered: policy.remembered })
    return { kind: 'challenge', challengeToken, remembered: policy.remembered }
  }

  const checkPasskeyOnly = deps.passkeySignInRequired
    ?? (await import('./mfa')).passkeySignInRequired
  if (await checkPasskeyOnly(userId))
    return { kind: 'passkey' }

  const doLogin = deps.loginUsingId
    ?? (async (id, opts) => (await import('./authentication')).Auth.loginUsingId(id, opts))
  const result = await doLogin(userId, {
    expiresInMinutes: policy.expiresInMinutes,
    withRefreshToken: policy.withRefreshToken,
    ...options.tokenOptions,
  })
  if (!result)
    return { kind: 'failed' }

  const checkMfaEnroll = deps.mfaEnrollmentPending
    ?? (await import('./mfa')).mfaEnrollmentPending
  const mfaEnrollmentRequired = await checkMfaEnroll(userId)
  return {
    kind: 'login',
    result,
    mfaEnrollmentRequired,
    remembered: policy.remembered,
  }
}
