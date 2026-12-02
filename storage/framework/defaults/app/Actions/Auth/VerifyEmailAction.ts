import { Action } from '@stacksjs/actions/runtime'
import { config } from '@stacksjs/config'
import { response } from '@stacksjs/router'

/**
 * The page a verification link lands on, with the outcome in the query:
 * `?verified=1`, or `?verified=0&reason=...`. A link is opened in a browser,
 * which used to be answered with a page of JSON.
 */
function landingPage(verified: boolean, reason?: string): Response {
  const target = new URL((config.auth as { emailVerification?: { redirectTo?: string } }).emailVerification?.redirectTo || '/', 'http://local.invalid')
  target.searchParams.set('verified', verified ? '1' : '0')
  if (reason)
    target.searchParams.set('reason', reason)
  return new Response(null, { status: 303, headers: { 'location': `${target.pathname}${target.search}`, 'cache-control': 'no-store' } })
}

function wantsPage(request: RequestInstance): boolean {
  const accept = request.headers.get('accept') ?? ''
  return accept.includes('text/html') && !accept.includes('application/json')
}

export default new Action({
  name: 'VerifyEmailAction',
  description: 'Verify user email address',
  method: 'GET',

  async handle(request: RequestInstance) {
    const userId = request.getParamAsInt('id')
    const token = request.getParam('token')
    const page = wantsPage(request)

    if (!userId || !token) {
      return page ? landingPage(false, 'invalid') : response.json({ success: false, message: 'Invalid verification link.' }, 422)
    }

    const { verifyEmail } = await import('@stacksjs/auth')
    const result = await verifyEmail(userId, token)

    if (!result.success) {
      return page ? landingPage(false, 'invalid') : response.json({ success: false, message: result.message }, 422)
    }

    return page ? landingPage(true) : response.json({ success: true, message: 'Email verified successfully.' })
  },
})
