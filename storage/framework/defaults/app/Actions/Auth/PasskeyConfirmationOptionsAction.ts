import { Action } from '@stacksjs/actions/runtime'
import { beginPasskeyConfirmation } from '@stacksjs/auth'
import { passkeyParty, passkeyFailure, passkeyJSON } from './passkey-config'
import { hasFullAccountAccess } from './token-request'

/**
 * Options for re-authenticating the signed-in user with one of their passkeys,
 * before a sensitive action such as a team ownership transfer
 * (stacksjs/stacks#3590). The returned ceremony and the browser's assertion go
 * to that action in place of a password.
 */
export default new Action({
  name: 'PasskeyConfirmationOptions',
  method: 'POST',
  async handle(request) {
    const party = passkeyParty()
    if (!party) return new Response(null, { status: 404 })

    try {
      const user = await request.user()
      if (!user) return new Response(null, { status: 401 })
      if (!await hasFullAccountAccess(request))
        return Response.json({ error: 'A scoped token cannot confirm with a passkey.' }, { status: 403 })

      return passkeyJSON(await beginPasskeyConfirmation(Number(user.id), party))
    }
    catch (error) { return passkeyFailure(error) }
  },
})
