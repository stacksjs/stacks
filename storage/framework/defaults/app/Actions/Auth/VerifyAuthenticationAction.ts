import type { AuthenticationCredentialJSON } from '@stacksjs/ts-auth'
import { Action } from '@stacksjs/actions/runtime'
import { Auth, authCookieForBrowserSession, finishEmailPasskeyAuthentication, PasskeyError, resolveBrowserSessionPolicy } from '@stacksjs/auth'
import { response } from '@stacksjs/router'
import { createCsrfCookie } from '@stacksjs/router/csrf'
import { relyingParty } from './passkey-config'

function csrfRequest(req?: unknown): Request {
  if (req && typeof (req as Request).url === 'string' && typeof (req as Request).headers?.get === 'function')
    return req as Request
  return new Request('http://localhost/')
}

export default new Action({
  name: 'VerifyAuthenticationAction',
  description: 'Verify authentication from passkey',
  method: 'POST',
  async handle(request: RequestInstance) {
    const body = request.all()
    const credential = body?.res as AuthenticationCredentialJSON | undefined
    if (!credential || typeof credential.id !== 'string' || credential.id.length === 0)
      return response.error('Invalid passkey credential', 422)

    try {
      const userId = await finishEmailPasskeyAuthentication(String(request.get('email') ?? ''), credential, relyingParty())

      const policy = resolveBrowserSessionPolicy(false)
      const session = await Auth.loginUsingId(userId, {
        expiresInMinutes: policy.expiresInMinutes,
        withRefreshToken: policy.withRefreshToken,
      })
      // Refused, not broken: a disabled account (stacksjs/stacks#3605) gets
      // the answer any other failed passkey gets.
      if (!session)
        return response.unauthorized('Authentication failed')

      const res = response.json({
        verified: true,
        access_token: session.token,
        refresh_token: session.refreshToken,
        token_type: 'Bearer',
        expires_in: session.expiresIn,
        token: session.token,
        user: {
          id: session.user?.id,
          email: session.user?.email,
          name: session.user?.name,
        },
      }, {
        headers: {
          'Set-Cookie': authCookieForBrowserSession(session.token, session.expiresIn),
          'Cache-Control': 'private, no-store',
          'Pragma': 'no-cache',
        },
      })
      res.headers.append('Set-Cookie', createCsrfCookie(csrfRequest(request)))
      return res
    }
    catch (error) {
      if (error instanceof PasskeyError)
        return response.unauthorized('Authentication failed')
      console.error('Authentication verification failed:', error)
      return response.serverError('Authentication verification failed')
    }
  },
})
