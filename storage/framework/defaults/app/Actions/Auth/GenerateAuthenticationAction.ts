import { Action } from '@stacksjs/actions/runtime'
import { beginEmailPasskeyAuthentication } from '@stacksjs/auth'
import { passkeyJSON, relyingParty } from './passkey-config'

export default new Action({
  name: 'PasskeyAuthenticationAction',
  description: 'Generate Passkey Authentication Options',
  method: 'GET',
  async handle(request: RequestInstance) {
    const email = request.get('email')

    if (!email)
      return Response.json({ error: 'Email is required' }, { status: 422 })

    // One answer whether or not the address has an account or a passkey.
    // The sign-in itself then fails the same way for each.
    return passkeyJSON(await beginEmailPasskeyAuthentication(String(email), relyingParty()))
  },
})
