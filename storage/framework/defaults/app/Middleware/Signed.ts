import { HttpError } from '@stacksjs/error-handling/http-error'
import { Middleware, verifySignedUrl } from '@stacksjs/router'

/**
 * Signed-URL verification middleware (stacksjs/stacks#1870 R-7).
 *
 * Verifies the HMAC `signature` (and optional `expires`) on the request
 * URL using the same `APP_KEY` / `STACKS_SIGNED_URL_SECRET` the
 * `signedUrl(...)` builder signs with. Drop in as `.middleware('signed')`
 * on any route minted by `signedUrl(...)`.
 *
 * Status codes:
 *   - `410 Gone`         — expired (link existed but is no longer valid)
 *   - `401 Unauthorized` — missing signature or tampered URL
 *
 * Throws `HttpError` so browser clicks on expired/tampered links receive a
 * proper HTML error page (or `Exceptions.renderable()` page) while API
 * clients receive the standard JSON / Problem Details error envelope with
 * `details.code`.
 */
export default new Middleware({
  name: 'Signed',
  // Priority 0 so signed-URL verification runs ahead of Auth (priority 1).
  priority: 0,
  async handle(request) {
    const result = verifySignedUrl(request.url)
    if (result.valid) return

    const isExpired = result.reason === 'expired'
    const status = isExpired ? 410 : 401
    const message = isExpired
      ? 'This signed link has expired.'
      : 'This signed link is invalid or missing a signature.'
    throw new HttpError(status, message, { code: result.reason })
  },
})
