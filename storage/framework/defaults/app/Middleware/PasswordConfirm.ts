import type { PasswordConfirmMiddlewareOptions } from '@stacksjs/auth'
import { createPasswordConfirmMiddleware } from '@stacksjs/auth'
import { Middleware } from '@stacksjs/router'

/**
 * Parse route middleware parameters such as:
 * - `password.confirm`
 * - `password.confirm:600` (timeout in seconds)
 * - `password.confirm:/settings/confirm-password` (custom redirect path)
 * - `password.confirm:/settings/confirm-password,600`
 */
export function parsePasswordConfirmParams(raw?: string): PasswordConfirmMiddlewareOptions {
  if (!raw || !raw.trim())
    return {}

  const parts = raw.split(',').map(part => part.trim()).filter(Boolean)
  const options: PasswordConfirmMiddlewareOptions = {}

  for (const part of parts) {
    const asNumber = Number(part)

    if (Number.isFinite(asNumber) && asNumber > 0) {
      options.timeoutSeconds = Math.floor(asNumber)
    }
    else if (part.startsWith('/') || part.startsWith('http://') || part.startsWith('https://')) {
      options.redirectTo = part
    }
  }

  return options
}

/**
 * Standard `(request, next) => Response` password confirmation middleware
 * wrapping `@stacksjs/auth`'s `createPasswordConfirmMiddleware`.
 */
export function passwordConfirmMiddleware(options: PasswordConfirmMiddlewareOptions = {}) {
  return createPasswordConfirmMiddleware(options)
}

/**
 * Password Confirm Middleware (`password.confirm`)
 *
 * Ensures the authenticated user has confirmed their password recently.
 * Returns `423 Locked` for JSON/API clients or `302` redirect to `/confirm-password`
 * for HTML requests when confirmation is missing or expired.
 */
export default new Middleware({
  name: 'password.confirm',
  priority: 4,

  async handle(request) {
    const rawParam = request._middlewareParams?.['password.confirm']
    const options = parsePasswordConfirmParams(rawParam)
    const guard = createPasswordConfirmMiddleware(options)

    let passed = false
    const response = await guard(request as unknown as Request, () => {
      passed = true
      return new Response(null, { status: 204 })
    })

    if (!passed) {
      throw response
    }
  },
})
