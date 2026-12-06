import { Action } from '@stacksjs/actions/runtime'
import { confirmEmailChange, EmailChangeError } from '@stacksjs/auth'
import { config } from '@stacksjs/config'
import { dispatch } from '@stacksjs/events'
import { logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'

/**
 * `GET /email/change/{token}`: the link sent to the new address. Applies the
 * change and lands on `auth.emailChange.redirectTo` (default `/`) with
 * `?email_changed=1`, or `?email_changed=0&reason=...`. A JSON client gets the
 * outcome as JSON.
 */
function landingPage(changed: boolean, reason?: string): Response {
  const target = new URL(config.auth?.emailChange?.redirectTo || '/', 'http://local.invalid')
  target.searchParams.set('email_changed', changed ? '1' : '0')
  if (reason)
    target.searchParams.set('reason', reason)
  return new Response(null, { status: 303, headers: { 'location': `${target.pathname}${target.search}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } })
}

function wantsPage(request: RequestInstance): boolean {
  const accept = request.headers.get('accept') ?? ''
  return accept.includes('text/html') && !accept.includes('application/json')
}

export default new Action({
  name: 'ConfirmEmailChangeAction',
  description: 'Apply an email change from its confirmation link',
  method: 'GET',

  async handle(request: RequestInstance) {
    const page = wantsPage(request)
    try {
      const changed = await confirmEmailChange(request.getParam('token'))
      await logActivity({ type: 'account.email_changed', description: 'Changed their email address', subject: { type: 'User', id: changed.userId } })
      dispatch('user:email-changed', { id: changed.userId, email: changed.email, previousEmail: changed.previousEmail })
      return page ? landingPage(true) : response.json({ success: true, email: changed.email })
    }
    catch (error) {
      if (error instanceof EmailChangeError)
        return page ? landingPage(false, error.reason) : response.json({ success: false, message: error.message, reason: error.reason }, { status: 422 })
      throw error
    }
  },
})
