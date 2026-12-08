import { authenticatedUser } from '@stacksjs/auth/middleware'
import { HttpError } from '@stacksjs/error-handling'
import { Middleware } from '@stacksjs/router'

/**
 * Ensure Email Is Verified Middleware
 *
 * Checks that the authenticated user has a verified email address.
 * Must be used after the 'auth' middleware.
 *
 * The refusal carries `details.code: 'email_not_verified'` and the address
 * that sends a new link (`details.resend_url`), so a client can tell it from
 * any other 403 and offer to resend instead of showing a dead end.
 *
 * Usage:
 * route.get('/dashboard', 'DashboardAction').middleware('auth').middleware('verified')
 */
export default new Middleware({
  name: 'verified',
  priority: 4,

  async handle(request) {
    const user = await authenticatedUser(request)

    if (!user) {
      throw new HttpError(401, 'Unauthenticated.')
    }

    if (!user.email_verified_at) {
      throw new HttpError(403, 'Your email address is not verified.', {
        code: 'email_not_verified',
        resend_url: '/email/verification-notification',
      })
    }
  },
})
