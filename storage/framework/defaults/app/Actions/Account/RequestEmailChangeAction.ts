import { Action } from '@stacksjs/actions/runtime'
import { Auth, EmailChangeError, requestEmailChange } from '@stacksjs/auth'
import { logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { accountHolder } from './account-request'

/**
 * `POST /me/email` `{ email, password }`: send a confirmation link to a new
 * address. The password is asked for again, because whoever controls the
 * address controls password resets. The address changes only when the link
 * is followed (`GET /email/change/{token}`).
 */
export default new Action({
  name: 'RequestEmailChangeAction',
  description: 'Ask to change the signed-in user\'s email address',
  method: 'POST',

  async handle(request: RequestInstance) {
    const user = await accountHolder(request, 'change the email address')
    if (user instanceof Response)
      return user
    const confirmed = await Auth.withVerifiedCredentials({ email: user.email, password: request.get<string | undefined>('password') }, async verified => String(verified.id) === String(user.id))
    if (!confirmed)
      return response.json({ message: 'Your password is not right.', errors: { password: ['Your password is not right.'] } }, { status: 422 })
    try {
      const sent = await requestEmailChange(user.id, request.get('email'))
      await logActivity({ type: 'account.email_change_requested', description: 'Asked to change their email address', subject: { type: 'User', id: user.id } })
      return response.json({ message: `We sent a confirmation link to ${sent.email}. Your address changes when you follow it.`, email: sent.email, expires_at: sent.expiresAt.toISOString() }, { status: 202 })
    }
    catch (error) {
      if (error instanceof EmailChangeError)
        return response.json({ message: error.message, errors: { email: [error.message] } }, { status: 422 })
      throw error
    }
  },
})
