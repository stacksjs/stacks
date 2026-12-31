import { Action } from '@stacksjs/actions/runtime'
import { Auth, authCookieForBrowserSession, finishPasskeyAuthentication, passwordChangePending, resolveBrowserSessionPolicy } from '@stacksjs/auth'
import { createCsrfCookie } from '@stacksjs/router/csrf'
import { passkeyFailure, passkeyParty } from './passkey-config'

function csrfRequest(req?: unknown): Request {
  if (req && typeof (req as Request).url === 'string' && typeof (req as Request).headers?.get === 'function')
    return req as Request

  return new Request('http://localhost/')
}

export default new Action({
  name: 'PasskeyAuthentication',
  method: 'POST',
  async handle(request) {
    const party = passkeyParty()
    if (!party) return new Response(null, { status: 404 })
    if (request.headers.get('origin') !== new URL(party.origin).origin) return new Response(null, { status: 403 })

    try {
      const body = request.all()
      const id = await finishPasskeyAuthentication(
        body.ceremony as Parameters<typeof finishPasskeyAuthentication>[0],
        body.credential as Parameters<typeof finishPasskeyAuthentication>[1],
        party,
      )
      const policy = resolveBrowserSessionPolicy(body.remember)
      const session = await Auth.loginUsingId(id, { expiresInMinutes: policy.expiresInMinutes, withRefreshToken: policy.withRefreshToken })
      if (!session) return new Response(null, { status: 401 })

      const changePassword = await passwordChangePending(Number(session.user?.id ?? id))
      const res = Response.json({
        access_token: session.token,
        ...(session.refreshToken ? { refresh_token: session.refreshToken } : {}),
        token_type: 'Bearer',
        token: session.token,
        user: { id: session.user?.id, email: session.user?.email, name: session.user?.name },
        expires_in: session.expiresIn,
        remembered: policy.remembered,
        ...(changePassword ? { password_change_required: true } : {}),
      }, {
        headers: {
          'Cache-Control': 'private, no-store',
          'Pragma': 'no-cache',
          'Set-Cookie': authCookieForBrowserSession(session.token, session.expiresIn),
        },
      })

      res.headers.append('Set-Cookie', createCsrfCookie(csrfRequest(request)))
      return res
    }
    catch (error) { return passkeyFailure(error) }
  },
})
