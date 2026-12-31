import { Action } from '@stacksjs/actions/runtime'
import { finishPasskeyRegistration } from '@stacksjs/auth'
import { dispatch } from '@stacksjs/events'
import { logActivity } from '@stacksjs/orm'
import { passkeyParty, passkeyFailure, passkeyJSON } from './passkey-config'
import { hasFullAccountAccess } from './token-request'

export default new Action({
  name: 'PasskeyRegistration',
  method: 'POST',
  async handle(request) {
    const party = passkeyParty()
    if (!party) return new Response(null, { status: 404 })

    try {
      const user = await request.user()
      if (!user) return new Response(null, { status: 401 })
      if (!await hasFullAccountAccess(request))
        return new Response(JSON.stringify({ error: 'A scoped token cannot enroll passkeys.' }), { status: 403, headers: { 'Content-Type': 'application/json' } })

      const body = request.all()
      await finishPasskeyRegistration(
        Number(user.id),
        body.ceremony as Parameters<typeof finishPasskeyRegistration>[1],
        body.credential as Parameters<typeof finishPasskeyRegistration>[2],
        party,
        { name: typeof body.name === 'string' ? body.name : undefined },
      )
      await logActivity({ type: 'account.passkey_added', description: 'Added a passkey', subject: { type: 'User', id: Number(user.id) } })
      dispatch('user:passkey-added', { id: Number(user.id), email: String(user.email) })
      return passkeyJSON({ ok: true })
    }
    catch (error) { return passkeyFailure(error) }
  },
})
