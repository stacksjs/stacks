import { Action } from '@stacksjs/actions/runtime'
import { generateRegistrationOptions, getUserPasskeys, passkeyDescriptors, registrationOptionsToJSON, storeWebAuthnChallenge } from '@stacksjs/auth'
import { config } from '@stacksjs/config'
import { hasFullAccountAccess } from './token-request'

export default new Action({
  name: 'PasskeyRegistrationAction',
  description: 'Generate Passkey Registration Options',
  method: 'POST',
  async handle(request: RequestInstance) {
    // Enrolling a passkey attaches a new login credential to an
    // account — the identity MUST come from the caller's own
    // authenticated session, never a client-supplied `email` field.
    // Trusting `request.get('email')` here let anyone who knew a
    // victim's email register a passkey against that victim's
    // account and log in as them, no password required. This route
    // must stay behind `middleware('auth')` — see routes/dashboard.ts.
    const user = await request.user()

    if (!user)
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    if (!await hasFullAccountAccess(request))
      return Response.json({ error: 'A scoped token cannot enroll passkeys.' }, { status: 403 })

    const userPasskeys = await getUserPasskeys(user.id as number)
    const userEmail = user.email ?? ''

    // Use configured app URL for rpID instead of hardcoded localhost
    const appUrl = config.app?.url || 'localhost'
    const rpID = new URL(appUrl.startsWith('http') ? appUrl : `https://${appUrl}`).hostname
    const rpName = config.app?.name || 'Stacks'

    const options = await generateRegistrationOptions({
      rpName,
      rpID,
      // The WebAuthn user handle. It was omitted entirely, and the generator
      // does `new TextEncoder().encode(options.userID)` - so every passkey was
      // registered against the handle "undefined", the same one for every
      // user. `storePasskey` records the email as `webauthn_user_id`, so the
      // email is the handle the two halves have to agree on.
      userID: userEmail,
      userName: userEmail,
      attestationType: 'none',
      // See `passkeyDescriptors` for the JSON-vs-ArrayBuffer boundary; since
      // ts-auth 0.4.4 the descriptor type accepts the base64url id directly.
      excludeCredentials: passkeyDescriptors(userPasskeys),
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'preferred',
        authenticatorAttachment: 'platform',
      },
    })

    // Persist the challenge server-side so VerifyRegistrationAction
    // can consume it instead of trusting `body.challenge`. See
    // stacksjs/stacks#1866.
    await storeWebAuthnChallenge(user.id as number, options.challenge, 'registration')

    // JSON has no byte arrays: the challenge and the handle go as base64url.
    return registrationOptionsToJSON(options)
  },
})
