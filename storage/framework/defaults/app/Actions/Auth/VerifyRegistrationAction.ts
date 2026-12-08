import { Action } from '@stacksjs/actions/runtime'
import {
  consumeWebAuthnChallenge,
  setCurrentRegistrationOptions,
  verifyRegistrationResponse,
} from '@stacksjs/auth'
import { config } from '@stacksjs/config'
import { hasFullAccountAccess } from './token-request'

export default new Action({
  name: 'VerifyRegistrationAction',
  description: 'Verify the registration passkey',
  method: 'POST',
  async handle(request: RequestInstance) {
    const body = request.all()

    // Same identity rule as GenerateRegistrationAction: the account a
    // passkey gets attached to must be the caller's own authenticated
    // session, never a client-supplied `email` field. This route must
    // stay behind `middleware('auth')` — see routes/dashboard.ts.
    const user = await request.user()

    if (!user)
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    if (!await hasFullAccountAccess(request))
      return Response.json({ error: 'A scoped token cannot enroll passkeys.' }, { status: 403 })

    // Read + delete the server-stored registration challenge for this
    // user. The previous flow accepted `body.challenge` from the
    // client; persisting it here closes the same replay vector that
    // the authentication path closed in stacksjs/stacks#1866.
    const expectedChallenge = await consumeWebAuthnChallenge(user.id as number, 'registration')
    if (!expectedChallenge) {
      return Response.json(
        { error: 'Registration challenge missing or expired — please retry from the start.' },
        { status: 401 },
      )
    }

    // Derive origin and rpID from app config instead of hardcoding localhost
    const appUrl = config.app?.url || 'http://localhost:3333'
    const parsedAppUrl = new URL(appUrl.startsWith('http') ? appUrl : `https://${appUrl}`)
    const expectedOrigin = parsedAppUrl.origin
    const expectedRPID = parsedAppUrl.hostname

    try {
      // Positional, as the function is declared. Passing one options object
      // meant `credential.response` was undefined, the read threw, the catch
      // swallowed it and every registration came back `verified: false` -
      // passkey registration could never succeed through this action.
      const verification = await verifyRegistrationResponse(
        body.attResp,
        expectedChallenge,
        expectedOrigin,
        expectedRPID,
        { requireUserVerification: true },
      )

      if (!verification.verified)
        return Response.json({ error: 'Registration verification failed' }, { status: 400 })

      await setCurrentRegistrationOptions({ id: Number(user.id), email: user.email }, verification)

      return verification
    }
    catch (error) {
      console.error('Passkey verification failed:', error)
      return Response.json({ error: 'Registration verification failed' }, { status: 400 })
    }
  },
})
