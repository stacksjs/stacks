import { Action } from '@stacksjs/actions/runtime'
import { Auth, authCookieForBrowserSession, DISPLAY_NAME_MAX_LENGTH, DISPLAY_NAME_MIN_LENGTH, mfaEnrollmentPending, resolveBrowserSessionPolicy } from '@stacksjs/auth'
import { registerDashboardAdministrator } from '@stacksjs/auth/dashboard-setup'
import { getCurrentRequest, response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'
import { createCsrfCookie } from '../../Middleware/Csrf'
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, PASSWORD_POLICY_MESSAGE } from '../../password-policy'

export default new Action({
  name: 'CompleteDashboardSetupAction',
  description: 'Create the first dashboard administrator using a one-time setup link',
  method: 'POST',
  validations: {
    name: { rule: schema.string().min(DISPLAY_NAME_MIN_LENGTH).max(DISPLAY_NAME_MAX_LENGTH).required() },
    email: { rule: schema.string().email().required() },
    password: {
      rule: schema.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH).required(),
      message: PASSWORD_POLICY_MESSAGE,
    },
  },

  async handle(request: RequestInstance) {
    const password = request.get('password')
    if (password !== request.get('password_confirmation'))
      return response.json({ message: 'The two passwords must match.' }, { status: 422 })

    const policy = resolveBrowserSessionPolicy(false)
    const session = await registerDashboardAdministrator(
      request.get('token'),
      { email: request.get('email'), name: request.get('name'), password },
      { expiresInMinutes: policy.expiresInMinutes, withRefreshToken: policy.withRefreshToken },
    )
    const user = await Auth.getUserFromToken(session.token)
    const enroll = Boolean(user && await mfaEnrollmentPending(Number(user.id)))
    const result = response.json({ mfa_enrollment_required: enroll }, {
      status: 201,
      headers: {
        'Set-Cookie': authCookieForBrowserSession(session.token, session.expiresIn),
        'Cache-Control': 'private, no-store',
        'Pragma': 'no-cache',
      },
    })
    const current = getCurrentRequest() as unknown as Request | undefined
    if (current)
      result.headers.append('Set-Cookie', createCsrfCookie(current))
    return result
  },
})
