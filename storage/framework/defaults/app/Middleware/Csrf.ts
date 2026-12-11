import { timingSafeEqual } from 'node:crypto'
import { HttpError } from '@stacksjs/error-handling/http-error'
import type { EnhancedRequest } from '@stacksjs/router'
import {
  createCsrfCookie,
  CSRF_COOKIE_NAME,
  csrfCookieToken,
  generateCsrfToken,
  isSecureCsrfOrigin,
  responseDeclaresShared,
  responseMayUseCsrfToken,
  seedCsrfCookieIfMissing,
} from '@stacksjs/router/csrf'
import { Middleware, parseBearerToken } from '@stacksjs/router/middleware'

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

const CSRF_HEADER_NAME = 'x-csrf-token'
/** `FORM_REFUSAL` in @stacksjs/router, by its registered name: this module does not load the router. */
const CSRF_FORM_REFUSAL = Symbol.for('stacks.formRefusal')
const CSRF_FORM_MESSAGE = 'This form was open too long to be sent safely, so nothing was saved. Check it and send it again.'
const TOKEN_BYTES = 32
const TOKEN_HEX_LENGTH = TOKEN_BYTES * 2
const TOKEN_ENCODER = new TextEncoder()
const LEFT_TOKEN_BYTES = new Uint8Array(TOKEN_HEX_LENGTH)
const RIGHT_TOKEN_BYTES = new Uint8Array(TOKEN_HEX_LENGTH)

/**
 * Constant-time string compare. `===` leaks token length & match-prefix
 * length via timing - `timingSafeEqual` does not.
 */
function safeEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (a.length !== b.length) return false
  try {
    // Generated tokens are fixed-width ASCII hex. Reuse module-local scratch
    // arrays for that dominant path: this function is synchronous, so another
    // request cannot interleave between encoding and comparison. If either
    // value is not 64 bytes of UTF-8, retain the allocation-based fallback.
    if (a.length === TOKEN_HEX_LENGTH) {
      const left = TOKEN_ENCODER.encodeInto(a, LEFT_TOKEN_BYTES)
      const right = TOKEN_ENCODER.encodeInto(b, RIGHT_TOKEN_BYTES)
      if (
        left.read === TOKEN_HEX_LENGTH
        && left.written === TOKEN_HEX_LENGTH
        && right.read === TOKEN_HEX_LENGTH
        && right.written === TOKEN_HEX_LENGTH
      ) {
        return timingSafeEqual(LEFT_TOKEN_BYTES, RIGHT_TOKEN_BYTES)
      }
    }
    return timingSafeEqual(TOKEN_ENCODER.encode(a), TOKEN_ENCODER.encode(b))
  }
  catch {
    return false
  }
}

/**
 * Returns true when the request carries a `Authorization: Bearer …`
 * credential — those clients are exempt from CSRF (they're not riding
 * an ambient cookie credential, so cross-site forgery doesn't apply).
 */
function hasBearerToken(req: Request): boolean {
  // The same parser Auth uses, so a request is exempt here exactly when Auth
  // will authenticate it by that token rather than by its cookie.
  return parseBearerToken(req.headers.get('authorization')) !== null
}

/**
 * Validate one request with the framework's native CSRF contract.
 *
 * Exported so direct framework-owned handlers that intentionally sit outside
 * the router, such as the local dashboard config editor, can enforce the same
 * double-submit and bearer-token rules without duplicating security logic.
 */
function assertValidCsrfRequest(request: Request | EnhancedRequest): void {
  // Fetch normalizes standard methods when constructing the Request.
  const method = request.method

  // Safe methods don't mutate state — no token check needed.
  // Token *seeding* (set the cookie if it's missing) happens after
  // the response is built; we don't have a post-response hook
  // here, so action handlers / SPAs can call `generateCsrfToken()`
  // themselves on the first GET they need it for.
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return

  // Per-action opt-out: an action exporting `skipCsrf: true` (or
  // `csrf: false`) has declared it can't participate in CSRF
  // (webhooks, third-party callbacks). The router stamps a hint on
  // the request when it resolves such an action; if that hint is
  // present, skip enforcement.
  const enhanced = request as EnhancedRequest
  if (enhanced._skipCsrf === true) return

  // Look up the submitted token. Header is the SPA path; body field
  // is the traditional form-post path. We accept either.
  const headerToken = request.headers.get(CSRF_HEADER_NAME)

  // A browser or SPA that supplied an explicit CSRF header should take the
  // matching-token path first. Bearer-only clients still exit immediately,
  // while a malformed CSRF header on a bearer request retains the exemption
  // after validation fails below.
  if (!headerToken && hasBearerToken(request)) return

  const body = enhanced.jsonBody || enhanced.formBody || {}
  // A parsed body is `unknown`-valued: the token is validated as a string
  // two lines down, so read it as one rather than asserting it is one.
  const rawBodyToken = (body as Record<string, unknown> | undefined)?._token
    ?? (body as Record<string, unknown> | undefined)?.csrf_token
  const bodyToken: string | undefined = typeof rawBodyToken === 'string' ? rawBodyToken : undefined

  const submitted = (typeof headerToken === 'string' && headerToken)
    || (typeof bodyToken === 'string' && bodyToken)
    || ''

  const cookieToken = csrfCookieToken(request)

  if (submitted && cookieToken && safeEqual(submitted, cookieToken)) return

  // Preserve bearer precedence when a client happens to send both headers.
  if (headerToken && hasBearerToken(request)) return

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

export default new Middleware({
  name: 'csrf',
  // Run early — before auth, so we don't waste auth work on a request
  // we're going to reject anyway. After maintenance/throttle though.
  priority: 2,

  handle(request) {
    assertValidCsrfRequest(request)
  },
})
