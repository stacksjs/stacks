import { verifyApiKey } from '@stacksjs/auth'
import { HttpError } from '@stacksjs/error-handling'
import { Middleware } from '@stacksjs/router'

/**
 * API Middleware
 *
 * Requires a valid API key (stacksjs/stacks#3555): read from the
 * `config.auth.apiKeys.header` header (`X-Api-Key` by default) or from
 * `Authorization: Bearer <key>`, and checked for revocation, expiry, suspension, its IP
 * allowlist, its origin allowlist when it is a publishable key, and the scopes
 * a route names. A missing or invalid key is a 401; a key that may not do this,
 * from here, is a 403.
 *
 * The verified key is on `request._apiKey`, and what it belongs to on
 * `request._apiKeyOwner` (`{ type, id }`).
 *
 * Usage:
 * route.group({ middleware: 'api' }, () => {
 *   route.get('/v1/data', 'DataAction')
 * })
 * route.get('/v1/geocode', 'GeocodeAction').middleware('api:geocode.read')
 */
export default new Middleware({
  name: 'api',
  priority: 1,

  async handle(request) {
    const raw = request._middlewareParams?.api
    const scopes = typeof raw === 'string' ? raw.split(',').map(scope => scope.trim()).filter(Boolean) : []

    const verification = await verifyApiKey(request as unknown as Request, { scopes })
    if (!verification.ok)
      throw new HttpError(verification.status, verification.message)

    request._apiKey = verification.key
    request._apiKeyOwner = { type: verification.key.ownerType, id: verification.key.ownerId }
  },
})
