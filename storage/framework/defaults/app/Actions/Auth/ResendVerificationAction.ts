import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'ResendVerificationAction',
  description: 'Resend email verification link',
  method: 'POST',

  async handle(request: RequestInstance) {
    const user = await request.user()

    if (!user) {
      return response.unauthorized('Unauthenticated.')
    }

    const { resendVerificationEmail } = await import('@stacksjs/auth')
    const result = await resendVerificationEmail({ ...user, id: Number(user.id) })

    if (!result.success) {
      return response.json({ success: false, message: result.message }, 422)
    }

    return response.json({ success: true, message: result.message })
  },
})
