import { Action } from '@stacksjs/actions/runtime'
import { recordPasswordConfirmation } from '@stacksjs/auth'
import { confirmUserPassword } from '@stacksjs/auth/team-seats'
import { schema } from '@stacksjs/validation/runtime'
import { PASSWORD_MAX_LENGTH } from '../../password-policy'
import { accountHolder } from '../Account/account-request'

const WRONG_PASSWORD = 'That password is not right.'

/**
 * `POST /confirm-password` `{ password }`: what the `password.confirm`
 * middleware sends people to do. Covers the session or token that asked, for
 * `config.auth.passwordConfirmTimeout` seconds.
 */
export default new Action({
  name: 'ConfirmPasswordAction',
  description: 'Confirm the signed-in user\'s password before a protected page',
  method: 'POST',

  validations: {
    password: {
      rule: schema.string().max(PASSWORD_MAX_LENGTH).required(),
      message: 'Enter your password.',
    },
  },

  async handle(request: RequestInstance) {
    const user = await accountHolder(request, 'confirm the password')
    if (user instanceof Response)
      return user
    const headers = { 'Cache-Control': 'private, no-store' }
    if (!await confirmUserPassword(user.id, request.get('password')))
      return Response.json({ message: WRONG_PASSWORD, errors: { password: [WRONG_PASSWORD] } }, { status: 422, headers })
    const { expiresIn } = await recordPasswordConfirmation(request as unknown as Request, user.id)
    return Response.json({ confirmed: true, expires_in: expiresIn }, { headers })
  },
})
