import { Action } from '@stacksjs/actions/runtime'
import { Auth, authCookieForBrowserSession, clearSessionHandoffCookie, createTwoFactorChallenge, getTwoFactorState, mfaEnrollmentPending, passkeySignInRefusal, passkeySignInRequired, passwordChangePending, readSessionHandoffCookie, redeemSessionHandoff, resolveBrowserSessionPolicy } from '@stacksjs/auth'
import { createCsrfCookie } from '@stacksjs/router/csrf'

/**
 * A JSON answer that keeps every `Set-Cookie` in `headers`.
 *
 * `Response.json` is not the platform's once the router is loaded: bun-router
 * replaces it with a helper that copies the headers into a plain object, so of
 * several `Set-Cookie` values only the last one is sent. The success answer
 * below carries three (the spent hand-off cookie, the auth cookie and the
 * rotated CSRF cookie), and losing the first two signs nobody in.
 */
function json(body: unknown, headers: Headers, status = 200): Response {
  headers.set('Content-Type', 'application/json')
  return new Response(JSON.stringify(body), { status, headers })
}

/**
 * `POST /auth/handoff` — trade a one-use sign-in code for a session.
 *
 * SocialCallbackAction ends by redirecting with a 60-second code in the URL
 * fragment and a matching HttpOnly cookie. `useAuth().completeSocialLogin()`
 * posts the code here. The code redeems once, and only with the cookie that
 * was set beside it (or, for a native app whose sign-in sheet has its own
 * cookie jar, the `verifier` behind the challenge it started with). A code
 * copied out of history, a log or another browser answers 401.
 *
 * The answer is LoginAction's: an OAuth2-shaped token pack plus the auth
 * cookie for server-rendered pages. For an account with 2FA on it is
 * LoginAction's challenge instead, and the session begins at
 * VerifyTwoFactorLoginAction (stacksjs/stacks#3596).
 *
 * CSRF is skipped on the route because the binding cookie is the proof a
 * CSRF token would add: a cross-site page can neither read the code nor make
 * the browser present someone else's binding cookie.
 */
export default new Action({
  name: 'SessionHandoffAction',
  description: 'Redeems a one-use sign-in handoff code for a session.',
  method: 'POST',

  async handle(request: RequestInstance) {
    const code = String(request.get('code') ?? '')
    const verifier = request.get('verifier')
    const secret = typeof verifier === 'string' && verifier
      ? verifier
      : readSessionHandoffCookie(request.headers.get('cookie'), code)

    const headers = new Headers({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
    if (/^[a-f0-9]{64}$/.test(code))
      headers.append('Set-Cookie', await clearSessionHandoffCookie(code))

    const handoff = await redeemSessionHandoff(code, secret)
    if (!handoff)
      return json({ error: 'This sign-in expired or was started in another browser. Please try again.' }, headers, 401)

    // The baseline (not remembered) browser session, as the other sign-in paths issue.
    const policy = resolveBrowserSessionPolicy(false)

    // A handoff proves the first factor only: a provider sign-in, or a native
    // app's sign-in sheet. An account with 2FA on stops at the same challenge
    // password and magic-link sign-in return, so a linked provider is not a
    // way around the second factor.
    if ((await getTwoFactorState(handoff.userId)).enabled) {
      return json({
        requires_two_factor: true,
        challenge_token: await createTwoFactorChallenge(handoff.userId, { remembered: policy.remembered }),
      }, headers)
    }

    // An account that must have a second factor, and whose one is a passkey,
    // signs in with the passkey (stacksjs/stacks#3601).
    if (await passkeySignInRequired(handoff.userId))
      return json(passkeySignInRefusal(), headers, 403)

    const result = await Auth.loginUsingId(handoff.userId, {
      expiresInMinutes: policy.expiresInMinutes,
      withRefreshToken: policy.withRefreshToken,
    })
    if (!result?.token)
      return json({ error: 'Sign-in could not be completed. Please try again.' }, headers, 401)

    headers.append('Set-Cookie', authCookieForBrowserSession(result.token, result.expiresIn))
    headers.append('Set-Cookie', createCsrfCookie(request as unknown as Request))
    const user = result.user
    // Signed in, and required to have a second factor it does not have yet
    // (stacksjs/stacks#3601).
    const enroll = await mfaEnrollmentPending(handoff.userId)
    const changePassword = await passwordChangePending(handoff.userId)
    return json({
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
    }, headers)
  },
})
