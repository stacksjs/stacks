import { HttpError } from '@stacksjs/error-handling/http-error'
import type { EnhancedRequest } from '@stacksjs/router'
import {
  BUILTIN_CSRF_MIDDLEWARE_KEY,
  createCsrfCookie,
  CSRF_COOKIE_NAME,
  csrfCookieToken,
  generateCsrfToken,
  isSecureCsrfOrigin,
  isValidCsrfRequest,
  responseDeclaresShared,
  responseMayUseCsrfToken,
  seedCsrfCookieIfMissing,
} from '@stacksjs/router/csrf'
import { Middleware } from '@stacksjs/router/middleware'

export {
  createCsrfCookie,
  CSRF_COOKIE_NAME,
  csrfCookieToken,
  generateCsrfToken,
  isSecureCsrfOrigin,
  responseDeclaresShared,
  responseMayUseCsrfToken,
  seedCsrfCookieIfMissing,
}

/**
 * CSRF Protection Middleware (default-on for unsafe methods)
 *
 * Design decision: enforce by default.
 *  Historical Stacks ran the CSRF middleware as opt-in, which left every
 *  POST/PUT/PATCH/DELETE route undefended unless an author remembered to
 *  add `.middleware('csrf')`. Forgetting is a security regression by
 *  default — flipping the polarity (default-on, explicit opt-out) is the
 *  modern Rails/Laravel posture.
 *
 * Pattern: stateless double-submit cookie.
 *   1. Server issues a 32-byte random token in a non-HttpOnly cookie
 *      (`X-CSRF-Token`) on safe (GET/HEAD/OPTIONS) responses.
 *   2. Client-side JS reads that cookie and echoes it back on unsafe
 *      requests via the `X-CSRF-Token` header (or a `_token` body field
 *      for traditional form submissions).
 *   3. Server compares header/body value to cookie value with a
 *      timing-safe equality check.
 *
 * Why double-submit (and not server-stored tokens):
 *   - Stateless. No session/cache lookup on the hot path — just a
 *     constant-time string compare.
 *   - Same origin policy means a cross-site attacker can't read the
 *     cookie value, so they can't forge the matching header.
 *   - Cookie is `SameSite=Lax`, so most cross-site contexts won't even
 *     ship it; the double-submit check is a belt-and-braces layer for
 *     the gaps SameSite leaves (e.g. top-level GET → POST chains via
 *     forms).
 *
 * Bypass (in priority order):
 *   1. Safe methods (GET/HEAD/OPTIONS) — no body to forge, no check.
 *   2. `Authorization: Bearer …` present — API token clients are
 *      immune by definition (a CSRF attacker can't read tokens from
 *      Authorization headers, only forge cookie-auth requests).
 *   3. Per-action `skipCsrf: true` — webhooks/callbacks that legitimately
 *      can't carry a CSRF cookie. The action sets this on its default
 *      export and the router's CSRF check skips it.
 *   4. Per-route `.skipCsrf()` — same intent, route-level.
 *
 * @example
 * ```ts
 * // Implicit — every POST is CSRF-checked
 * route.post('/posts', 'Actions/CreatePost')
 *
 * // Explicit opt-out for a webhook
 * route.post('/webhooks/stripe', 'Actions/StripeWebhook').skipCsrf()
 *
 * // Or via the action itself
 * export default {
 *   skipCsrf: true,
 *   async handle(req) { … },
 * }
 * ```
 */

/** `FORM_REFUSAL` in @stacksjs/router, by its registered name: this module does not load the router. */
const CSRF_FORM_REFUSAL = Symbol.for('stacks.formRefusal')
const CSRF_FORM_MESSAGE = 'This form was open too long to be sent safely, so nothing was saved. Check it and send it again.'

/**
 * Validate one request with the framework's native CSRF contract.
 *
 * Exported so direct framework-owned handlers that intentionally sit outside
 * the router, such as the local dashboard config editor, can enforce the same
 * double-submit and bearer-token rules without duplicating security logic.
 */
function assertValidCsrfRequest(request: Request | EnhancedRequest): void {
  if (isValidCsrfRequest(request as Request & { _skipCsrf?: boolean, jsonBody?: unknown, formBody?: unknown }))
    return

  // 419 is the convention Laravel popularized for "CSRF token
  // mismatch" — it's not in the IANA list but most SPAs already
  // know how to refresh on 419. We use 403 for the strict-correct
  // status code instead (419 is non-standard).
  const refusal = new HttpError(403, 'CSRF token mismatch')
  // A browser form from this application's own page (a tab left open past
  // the token's life, a second tab that replaced it) goes back to that page
  // with this, and what was typed, instead of the 403 body. A script and a
  // form from anywhere else get the 403 as before (stacksjs/stacks#3311).
  Object.defineProperty(refusal, CSRF_FORM_REFUSAL, { value: { message: CSRF_FORM_MESSAGE, status: 403 } })
  throw refusal
}

export async function validateCsrfRequest(request: Request | EnhancedRequest): Promise<void> {
  assertValidCsrfRequest(request)
}

const csrfMiddleware = new Middleware({
  name: 'csrf',
  // Run early — before auth, so we don't waste auth work on a request
  // we're going to reject anyway. After maintenance/throttle though.
  priority: 2,

  handle(request) {
    assertValidCsrfRequest(request)
  },
})
;(csrfMiddleware as unknown as Record<symbol, unknown>)[BUILTIN_CSRF_MIDDLEWARE_KEY] = true

export default csrfMiddleware
