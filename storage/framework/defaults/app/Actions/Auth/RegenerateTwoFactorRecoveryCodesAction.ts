import { Action } from '@stacksjs/actions/runtime'
import { regenerateTwoFactorRecoveryCodes } from '@stacksjs/auth'
import { dispatch } from '@stacksjs/events'
import { logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'
import { hasFullAccountAccess } from './token-request'

/**
 * Replace the account's recovery codes with ten new ones, shown once. It takes
 * a current authenticator code (or one unused recovery code): a signed-in
 * session alone is not enough to mint new ways past the second factor.
 */
export default new Action({
  name: 'RegenerateTwoFactorRecoveryCodesAction',
  description: 'Replace two-factor recovery codes after proving the current factor',
  method: 'POST',

  validations: {
    code: {
      rule: schema.string().min(6).max(64).required(),
      message: 'Enter an authenticator code or a recovery code.',
    },
  },

  async handle(request: RequestInstance) {
    const user = await request.user()
    if (!user)
      return response.unauthorized('Unauthorized')
    if (!await hasFullAccountAccess(request))
      return response.forbidden('A scoped token cannot change recovery codes.')
    const codes = await regenerateTwoFactorRecoveryCodes(Number(user.id), String(request.get('code')))
    if (!codes)
      return response.json({ error: 'That code is not right, or two-factor authentication is off.' }, { status: 422, headers: { 'Cache-Control': 'private, no-store' } })
    await logActivity({ type: 'account.recovery_codes_regenerated', description: 'Made new two-factor recovery codes', subject: { type: 'User', id: Number(user.id) } })
    dispatch('user:recovery-codes-regenerated', { id: Number(user.id), email: String(user.email) })
    return response.json({ recoveryCodes: codes }, { headers: { 'Cache-Control': 'private, no-store', 'Pragma': 'no-cache' } })
  },
})
