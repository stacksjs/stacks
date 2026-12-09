import { Action } from '@stacksjs/actions/runtime'
import { changePassword } from '@stacksjs/auth'
import { dispatch } from '@stacksjs/events'
import { logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, PASSWORD_POLICY_MESSAGE } from '../../password-policy'
import { accountHolder, requestCredential, requestTokenId } from './account-request'

/**
 * `PUT /me/password` `{ current_password, password, password_confirmation }`.
 *
 * The current password is checked again (a session alone is not enough to
 * replace the way in), and every other session, token and pending reset is
 * revoked; this browser stays signed in. The account holder is emailed.
 */
export default new Action({
  name: 'UpdatePasswordAction',
  description: 'Change the signed-in user\'s password',
  method: 'PUT',

  validations: {
    current_password: {
      rule: schema.string().required(),
      message: 'Enter your current password.',
    },
    password: {
      rule: schema.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH).required(),
      message: PASSWORD_POLICY_MESSAGE,
    },
  },

  async handle(request: RequestInstance) {
    const user = await accountHolder(request, 'change the password')
    if (user instanceof Response)
      return user
    const password = request.get('password')
    if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH)
      return response.json({ message: PASSWORD_POLICY_MESSAGE, errors: { password: [PASSWORD_POLICY_MESSAGE] } }, { status: 422 })
    if (request.get('password_confirmation') !== password)
      return response.json({ message: 'The passwords do not match.', errors: { password_confirmation: ['The passwords do not match.'] } }, { status: 422 })
    const current = request.get('current_password')
    if (current === password)
      return response.json({ message: 'Choose a password different from your current one.', errors: { password: ['Choose a password different from your current one.'] } }, { status: 422 })

    const credential = requestCredential(request)
    const keepTokenId = await requestTokenId()
    const result = await changePassword(user.id, typeof current === 'string' ? current : '', password, {
      ...(keepTokenId !== undefined && { keepTokenId }),
      ...(credential.startsWith('bs1_') && { keepSessionId: credential }),
    })
    if (!result.success) {
      if (result.reason === 'invalid-current-password')
        return response.json({ message: 'Your current password is not right.', errors: { current_password: ['Your current password is not right.'] } }, { status: 422 })
      if (result.reason === 'user-not-found')
        return response.unauthorized('Unauthenticated.')
      // The password policy's own words (stacksjs/stacks#3604): too short, in
      // a breach, or one of the account's recent passwords.
      const message = result.message || PASSWORD_POLICY_MESSAGE
      return response.json({ message, errors: { password: [message] } }, { status: 422 })
    }

    await logActivity({ type: 'account.password_changed', description: 'Changed their password; other sessions were signed out', subject: { type: 'User', id: user.id } })
    dispatch('user:password-changed', { id: user.id, email: user.email })
    return response.json({ message: 'Your password was changed. Other devices were signed out.' })
  },
})
