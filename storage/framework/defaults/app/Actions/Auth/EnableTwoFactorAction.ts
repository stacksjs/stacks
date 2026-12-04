import { Action } from '@stacksjs/actions/runtime'
import { confirmTwoFactorSetup } from '@stacksjs/auth'
import { dispatch } from '@stacksjs/events'
import { logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'
import { hasFullAccountAccess } from './token-request'

export default new Action({
  name: 'EnableTwoFactorAction',
  description: 'Verify a TOTP setup code against the server-stashed pending secret and, if valid, enable 2FA',
  method: 'POST',

  validations: {
    code: {
      rule: schema.string().min(6).max(6).required(),
      message: 'Code must be a 6-digit TOTP code.',
    },
  },

  async handle(request: RequestInstance) {
    const user = await request.user()
    if (!user)
      return response.unauthorized('Unauthorized')
    if (!await hasFullAccountAccess(request))
      return response.forbidden('A scoped token cannot enable two-factor authentication.')

    const code = request.get('code')

    // Confirm the server-owned setup atomically. A mistyped code keeps the QR
    // usable, and recovery codes are returned once after the factor is saved.
    const result = await confirmTwoFactorSetup(user.id as number, code)
    if (!result.enabled)
      return response.json({ error: result.reason === 'missing' ? 'Setup expired. Start setup again.' : result.reason === 'already_enabled' ? 'Two-factor authentication is already enabled.' : 'Invalid code. Check your authenticator app and try again.' }, { status: 422, headers: { 'Cache-Control': 'private, no-store' } })

    await logActivity({ type: 'account.two_factor_enabled', description: 'Turned on two-factor authentication', subject: { type: 'User', id: Number(user.id) } })
    dispatch('user:two-factor-enabled', { id: user.id as number, email: String(user.email) })
    return response.json(result, { headers: { 'Cache-Control': 'private, no-store' } })
  },
})
