import type { AuthenticationCredential } from '@stacksjs/auth'
import { Action } from '@stacksjs/actions/runtime'
import {
  Auth,
  authCookieForBrowserSession,
  consumeWebAuthnChallenge,
  findAuthUserByEmail,
  getUserPasskey,
  resolveBrowserSessionPolicy,
  updatePasskeyCounter,
  verifyAuthenticationResponse,
} from '@stacksjs/auth'
import { config } from '@stacksjs/config'
import { response } from '@stacksjs/router'
import { createCsrfCookie } from '../../Middleware/Csrf'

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
    const credential = body?.res as AuthenticationCredential | undefined
    if (!credential || typeof credential.id !== 'string' || credential.id.length === 0)
      return response.error('Invalid passkey credential', 422)

    const email = request.get('email') ?? ''

    const user = await findAuthUserByEmail(email)

    if (!user)
      return response.unauthorized('Authentication failed')

    const userPasskey = await getUserPasskey(user.id as number, credential.id)

    if (!userPasskey)
      return response.unauthorized('Authentication failed')

    // Read + delete the server-stored challenge for this user. The
    // previous flow trusted `body.challenge` from the client, which
    // let an attacker replay a captured assertion as long as they
    // had the original challenge. Closing this gap was stacksjs/stacks#1866.
    const expectedChallenge = await consumeWebAuthnChallenge(user.id as number, 'authentication')
    if (!expectedChallenge)
      return response.unauthorized('Authentication challenge missing or expired — please retry from the start.')

    const pubkeyString = userPasskey.cred_public_key
    let jsonParse: Record<string, number>
    try {
      jsonParse = JSON.parse(pubkeyString) as Record<string, number>
    }
    catch {
      return response.serverError('Invalid public key format')
    }
    const publicKey = new Uint8Array(Object.values(jsonParse)).buffer

    // `consumeWebAuthnChallenge` already returns the bytes it stored. This
    // used to run them through `atob()`, which stringifies a Uint8Array to
    // "12,34,56..." before decoding it - so the challenge never matched and
    // passkey authentication could not succeed.
    const challengeBytes = expectedChallenge

    // Derive origin and rpID from app config instead of hardcoding localhost
    const appUrl = config.app?.url || 'http://localhost:3333'
    const parsedAppUrl = new URL(appUrl.startsWith('http') ? appUrl : `https://${appUrl}`)
    const expectedOrigin = parsedAppUrl.origin
    const expectedRPID = parsedAppUrl.hostname

    try {
      const verification = await verifyAuthenticationResponse(
        credential,
        challengeBytes,
        expectedOrigin,
        expectedRPID,
        publicKey,
        userPasskey.counter,
        { requireUserVerification: true },
      )

      if (!verification.verified)
        return response.unauthorized('Authentication failed')

      // Anti-cloning: persist the new counter and reject if it didn't
      // advance. Fail closed if newCounter is absent, and CAS against the
      // exact credential row verified above.
      const newCounter = verification.authenticationInfo?.newCounter
      if (typeof newCounter !== 'number') {
        return response.unauthorized('Authentication failed')
      }
      const advanced = await updatePasskeyCounter(user.id as number, credential.id, newCounter, {
        counter: Number(userPasskey.counter),
        cred_public_key: userPasskey.cred_public_key,
      })
      if (!advanced) {
        console.warn(`[VerifyAuthenticationAction] Refusing passkey login for user ${user.id} (${credential.id}): counter did not advance (stored=${userPasskey.counter}, received=${newCounter}) — possible cloned authenticator`)
        return response.unauthorized('Authentication failed')
      }

      const policy = resolveBrowserSessionPolicy(false)
      const session = await Auth.loginUsingId(user.id as number, {
        expiresInMinutes: policy.expiresInMinutes,
        withRefreshToken: policy.withRefreshToken,
      })
      // Refused, not broken: a disabled account (stacksjs/stacks#3605) gets
      // the answer any other failed passkey gets.
      if (!session)
        return response.unauthorized('Authentication failed')

      const res = response.json({
        ...verification,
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
      console.error('Authentication verification failed:', error)
      return response.serverError('Authentication verification failed')
    }
  },
})
