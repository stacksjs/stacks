import { Action } from '@stacksjs/actions/runtime'
import { PasskeyError, renamePasskey } from '@stacksjs/auth'
import { logActivity } from '@stacksjs/orm'
import { passkeyJSON, passkeyParty } from './passkey-config'
import { hasFullAccountAccess } from './token-request'

/**
 * `PATCH /auth/passkeys/{id}` `{ name }`: what the account holder calls one
 * of their passkeys ("Work laptop"). A blank name goes back to the default.
 * Renaming changes no way in, so it needs no re-authentication.
 */
export default new Action({
  name: 'PasskeyUpdate',
  method: 'PATCH',
  async handle(request) {
    const party = passkeyParty()
    if (!party) return new Response(null, { status: 404 })

    try {
      const user = await request.user()
      if (!user) return new Response(null, { status: 401 })
      if (!await hasFullAccountAccess(request))
        return Response.json({ error: 'A scoped token cannot rename passkeys.' }, { status: 403 })

      const id = request.getParam('id')
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,1366}$/.test(id)) return new Response(null, { status: 422 })
      if (!await renamePasskey(Number(user.id), id, request.get('name') ?? null))
        return Response.json({ error: 'No such passkey.' }, { status: 404 })

      await logActivity({ type: 'account.passkey_renamed', description: 'Renamed a passkey', subject: { type: 'User', id: Number(user.id) } })
      return passkeyJSON({ ok: true })
    }
    catch (error) {
      // A name that is too long is the caller's mistake, like any other field.
      if (error instanceof PasskeyError) return Response.json({ error: error.message }, { status: 422 })

      throw error
    }
  },
})
