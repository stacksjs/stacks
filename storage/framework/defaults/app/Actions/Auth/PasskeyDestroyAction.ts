import { Action } from '@stacksjs/actions/runtime'
import { verifyHash } from '@stacksjs/security'
import { PasskeyError, removePasskey } from '@stacksjs/auth'
import { dispatch } from '@stacksjs/events'
import { logActivity } from '@stacksjs/orm'
import { PASSWORD_MAX_LENGTH } from '../../password-policy'
import { passkeyParty, passkeyFailure, passkeyJSON } from './passkey-config'
import { hasFullAccountAccess } from './token-request'

export default new Action({
  name: 'PasskeyDestroy',
  method: 'DELETE',
  async handle(request) {
    const party = passkeyParty()
    if (!party) return new Response(null, { status: 404 })

    try {
      const user = await request.user()
      if (!user) return new Response(null, { status: 401 })
      if (!await hasFullAccountAccess(request))
        return new Response(JSON.stringify({ error: 'A scoped token cannot remove passkeys.' }), { status: 403, headers: { 'Content-Type': 'application/json' } })

      const id = request.getParam('id')
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,1366}$/.test(id)) return new Response(null, { status: 422 })
      // The password proves another way in. A wrong one is its own answer:
      // reported as "add a password first", it sent an owner who has one
      // looking for a setting rather than retyping it.
      let wrongPassword = false
      return await removePasskey(Number(user.id), id, async row => {
        if (typeof row.password !== 'string' || !row.password) return false

        const password = request.get('password')
        const proved = typeof password === 'string' && password.length > 0 && password.length <= PASSWORD_MAX_LENGTH && await verifyHash(password, row.password)
        wrongPassword = !proved
        return proved
      }).catch((error) => {
        if (wrongPassword && error instanceof PasskeyError)
          return Response.json({ error: 'The password is not right.' }, { status: 422, headers: { 'Cache-Control': 'no-store' } })
        throw error
      }).then(async (removed) => {
        if (removed instanceof Response)
          return removed
        if (!removed)
          return new Response(null, { status: 404 })
        await logActivity({ type: 'account.passkey_removed', description: 'Removed a passkey', subject: { type: 'User', id: Number(user.id) } })
        dispatch('user:passkey-removed', { id: Number(user.id), email: String(user.email) })
        return passkeyJSON({ ok: true })
      })
    }
    catch (error) { return passkeyFailure(error) }
  },
})
