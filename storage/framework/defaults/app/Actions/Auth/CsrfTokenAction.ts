import { Action } from '@stacksjs/actions/runtime'
import { createCsrfCookie, csrfCookieToken, generateCsrfToken } from '@stacksjs/router/csrf'

/**
 * Issue (or echo) the double-submit CSRF token and ensure its companion cookie
 * is set on the response. Useful for SPAs and embedded widgets that bootstrap
 * their CSRF token from an API endpoint (`route.get('/csrf-token', 'Actions/Auth/CsrfTokenAction')`).
 */
export default new Action({
  name: 'CsrfTokenAction',
  description: 'Return the current CSRF token and set the CSRF cookie',
  method: 'GET',
  apiResponse: false,

  async handle(request) {
    const rawRequest = request as unknown as Request
    const token = csrfCookieToken(rawRequest) || generateCsrfToken()
    return Response.json(
      { token },
      {
        headers: {
          'Cache-Control': 'no-store',
          'Set-Cookie': createCsrfCookie(rawRequest, token),
        },
      },
    )
  },
})
