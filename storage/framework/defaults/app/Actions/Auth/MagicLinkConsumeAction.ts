import { Action } from '@stacksjs/actions/runtime'
import { Auth, authCookieForBrowserSession, createTwoFactorChallenge, getTwoFactorState, mfaEnrollmentPending, passkeySignInRefusal, passkeySignInRequired, passwordChangePending, resolveBrowserSessionPolicy, withMagicLink } from '@stacksjs/auth'
import { config } from '@stacksjs/config'
import { getCurrentRequest, response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'
import { createCsrfCookie } from '@stacksjs/router/csrf'

function csrfRequest(req?: unknown): Request {
  if (req && typeof (req as Request).url === 'string' && typeof (req as Request).headers?.get === 'function')
    return req as Request
  const current = getCurrentRequest() as unknown as Request | undefined
  if (current && typeof current.url === 'string' && typeof current.headers?.get === 'function')
    return current
  return new Request('http://localhost/')
}

export default new Action({
  name: 'MagicLinkConsumeAction',
  description: 'Consume a magic link and sign the user in',
  method: 'POST',

  validations: {
    token: {
      rule: schema.string().min(16).max(255).required(),
      message: 'Token is required.',
    },
  },

  async handle(request: RequestInstance) {
    if (!config.auth.magicLink?.enabled)
      return response.notFound('Magic-link sign-in is not enabled')

    const policy = resolveBrowserSessionPolicy(false)
    const consumed = await withMagicLink(String(request.get('token')), async (grant) => {
      // Enforce TOTP 2FA on magic-link sign-in just like password sign-in so
      // an intercepted email link cannot bypass a user's second factor.
      const { enabled: twoFactorEnabled } = await getTwoFactorState(grant.userId)
      if (twoFactorEnabled) {
        return {
          kind: 'challenge' as const,
          grant,
          challengeToken: await createTwoFactorChallenge(grant.userId, { remembered: policy.remembered }),
        }
      }
      // A link proves the first factor only. An account that must have a
      // second factor, and whose one is a passkey, signs in with the passkey
      // (stacksjs/stacks#3601).
      if (await passkeySignInRequired(grant.userId))
        return { kind: 'passkey' as const, grant }
      return {
        kind: 'login' as const,
        grant,
        result: await Auth.loginUsingId(grant.userId, {
          expiresInMinutes: policy.expiresInMinutes,
          withRefreshToken: policy.withRefreshToken,
        }),
      }
    })
    if (!consumed.ok) {
      const messages: Record<string, string> = {
        invalid: 'That sign-in link is not valid.',
        expired: 'That sign-in link has expired. Request a new one.',
        used: 'That sign-in link was already used. Request a new one.',
        'no-user': 'That sign-in link is not valid.',
      }
      return response.unauthorized(messages[consumed.reason] ?? 'That sign-in link is not valid.')
    }

    if (consumed.value.kind === 'passkey')
      return response.json(passkeySignInRefusal(), { status: 403, headers: { 'Cache-Control': 'private, no-store', 'Pragma': 'no-cache' } })

    if (consumed.value.kind === 'challenge') {
      return response.json({
        requires_two_factor: true,
        challenge_token: consumed.value.challengeToken,
        redirect_to: consumed.value.grant.redirectTo,
      }, {
        headers: {
          'Cache-Control': 'private, no-store',
          'Pragma': 'no-cache',
        },
      })
    }

    // The same token pack + httpOnly cookie a password login issues, so
    // stxPageAuthMiddleware-gated pages treat passwordless users identically.
    const { grant, result } = consumed.value
    if (!result)
      return response.unauthorized('That sign-in link is not valid.')
    // Signed in, and required to have a second factor it does not have yet
    // (stacksjs/stacks#3601).
    const enroll = await mfaEnrollmentPending(grant.userId)
    const changePassword = await passwordChangePending(grant.userId)

    const res = response.json({
      access_token: result.token,
      refresh_token: result.refreshToken,
      token_type: 'Bearer',
      expires_in: result.expiresIn,
      redirect_to: grant.redirectTo,
      user: {
        id: result.user?.id,
        email: result.user?.email,
        name: result.user?.name,
      },
      ...(enroll ? { mfa_enrollment_required: true } : {}),
      ...(changePassword ? { password_change_required: true } : {}),
    }, {
      headers: {
        'Set-Cookie': authCookieForBrowserSession(result.token, result.expiresIn),
        'Cache-Control': 'private, no-store',
        'Pragma': 'no-cache',
      },
    })
    res.headers.append('Set-Cookie', createCsrfCookie(csrfRequest(request)))
    return res
  },
})
