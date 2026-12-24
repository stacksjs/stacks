import { Action } from '@stacksjs/actions/runtime'
import { Auth, authCookieForBrowserSession, createTwoFactorChallenge, getTwoFactorState, mfaEnrollmentPending, passkeySignInRefusal, passkeySignInRequired, passwordChangePending, resolveBrowserSessionPolicy } from '@stacksjs/auth'
import { getCurrentRequest, response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'
import { createCsrfCookie } from '@stacksjs/router/csrf'
import { PASSWORD_MAX_LENGTH, PASSWORD_PRESENCE_MESSAGE } from '../../password-policy'

function csrfRequest(req?: unknown): Request {
  if (req && typeof (req as Request).url === 'string' && typeof (req as Request).headers?.get === 'function')
    return req as Request
  const current = getCurrentRequest() as unknown as Request | undefined
  if (current && typeof current.url === 'string' && typeof current.headers?.get === 'function')
    return current
  return new Request('http://localhost/')
}

export default new Action({
  name: 'LoginAction',
  description: 'Login to the application',
  method: 'POST',

  validations: {
    email: {
      rule: schema.string().email().required(),
      message: 'Email must be a valid email address.',
    },
    // Presence only, NOT the creation policy. Enforcing a minimum length on
    // sign-in locks out every account created under a shorter one: the user is
    // told their own password is too short, with a 422 raised before the
    // credentials are ever checked. The policy belongs on the paths that SET a
    // password (#2226).
    password: {
      rule: schema.string().min(1).max(PASSWORD_MAX_LENGTH).required(),
      message: PASSWORD_PRESENCE_MESSAGE,
    },
  },

  async handle(request: RequestInstance) {
    const email = request.get('email')
    const password = request.get('password')
    const remember = request.get('remember')

    // Verify once, then keep the observed password version locked while
    // choosing and issuing the challenge or token. A completed password reset
    // cannot be followed by this old in-flight login minting fresh access.
    const decision = await Auth.withVerifiedCredentials({ email, password }, async (authedUser) => {
      const { enabled: twoFactorEnabled } = await getTwoFactorState(authedUser.id as number)
      const policy = resolveBrowserSessionPolicy(remember)
      if (twoFactorEnabled) {
        return {
          kind: 'challenge' as const,
          token: await createTwoFactorChallenge(authedUser.id as number, { remembered: policy.remembered }),
        }
      }
      // An account that must have a second factor, and whose one factor is a
      // passkey, signs in with the passkey (stacksjs/stacks#3601).
      if (await passkeySignInRequired(authedUser.id as number))
        return { kind: 'passkey' as const }
      return {
        kind: 'login' as const,
        result: await Auth.loginUsingId(authedUser.id as number, {
          expiresInMinutes: policy.expiresInMinutes,
          withRefreshToken: policy.withRefreshToken,
        }),
      }
    })
    if (!decision)
      return response.unauthorized('Incorrect email or password')

    if (decision.kind === 'passkey')
      return response.json(passkeySignInRefusal(), { status: 403, headers: { 'Cache-Control': 'private, no-store', 'Pragma': 'no-cache' } })

    if (decision.kind === 'challenge') {
      return response.json({
        requires_two_factor: true,
        challenge_token: decision.token,
      }, {
        headers: {
          'Cache-Control': 'private, no-store',
          'Pragma': 'no-cache',
        },
      })
    }

    const result = decision.result
    if (!result)
      return response.unauthorized('Incorrect email or password')

    const user = result.user
    // Signed in, and required to have a second factor it does not have yet:
    // the page sends the person to set one up (stacksjs/stacks#3601).
    const enroll = user ? await mfaEnrollmentPending(Number(user.id)) : false
    // Or with a password somebody else set, to choose their own first.
    const changePassword = user ? await passwordChangePending(Number(user.id)) : false

    // OAuth2-compatible payload. Clients should:
    //   - Send `Authorization: Bearer <access_token>` for API calls.
    //   - Cache the access token for at most `expires_in` seconds.
    //   - Exchange `refresh_token` at /auth/refresh when the access
    //     token nears expiry. The refresh token is single-use; the
    //     refresh response returns a new pair (rotation).
    // The legacy `token` field is kept for backward compatibility
    // with clients that haven't been updated yet — it shadows
    // `access_token` and will be removed in a future major.
    //
    // The same token also goes out as an httpOnly cookie, matching
    // SocialCallbackAction. Without it, how a browser ends up signed in
    // depended on which way it signed in: OAuth left a cookie, email+password
    // left only JSON, and a server-rendered page cannot read JSON — it posts a
    // form, follows a redirect, and comes back carrying nothing but cookies.
    // So the first authenticated document render had no way to identify the
    // user (#2306). The body is unchanged, so an API client that ignores the
    // cookie behaves exactly as before.
    const res = response.json({
      access_token: result.token,
      refresh_token: result.refreshToken,
      token_type: 'Bearer',
      expires_in: result.expiresIn,
      token: result.token,
      user: {
        id: user?.id,
        email: user?.email,
        name: user?.name,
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
