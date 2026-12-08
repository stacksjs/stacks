import { Action } from '@stacksjs/actions/runtime'
import { Auth, disableTwoFactor } from '@stacksjs/auth'
import { dispatch } from '@stacksjs/events'
import { logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'
import { PASSWORD_MAX_LENGTH } from '../../password-policy'
import { hasFullAccountAccess } from './token-request'

export default new Action({
  name: 'DisableTwoFactorAction',
  description: 'Disable TOTP 2FA for the authenticated user, after re-confirming their password',
  method: 'POST',

  validations: {
    password: {
      rule: schema.string().min(1).max(PASSWORD_MAX_LENGTH).required(),
      message: 'Password is required to disable two-factor authentication.',
    },
  },

  async handle(request: RequestInstance) {
    const user = await request.user()
    if (!user)
      return response.unauthorized('Unauthorized')
    if (!await hasFullAccountAccess(request))
      return response.forbidden('A scoped token cannot disable two-factor authentication.')

    const password = request.get('password')

    // Disabling 2FA weakens the account — require the password again
    // rather than trusting the bearer token alone (a stolen/leaked
    // token shouldn't be enough to turn off the second factor it's
    // meant to help guard against).
    // Bind reconfirmation to the same account and password version while
    // disabling. A concurrent password reset must invalidate this request.
    const confirmed = await Auth.withVerifiedCredentials({ email: user.email, password }, async (verifiedUser) => {
      if (String(verifiedUser.id) !== String(user.id))
        return false
      await disableTwoFactor(user.id as number)
      return true
    })
    if (!confirmed)
      return response.unauthorized('Incorrect password')

    await logActivity({ type: 'account.two_factor_disabled', description: 'Turned off two-factor authentication', subject: { type: 'User', id: Number(user.id) } })
    dispatch('user:two-factor-disabled', { id: user.id as number, email: String(user.email) })
    return response.json({ enabled: false })
  },
})
