import { describe, expect, test } from 'bun:test'
import { buildRouteManifest } from '@stacksjs/hq/route-manifest'

/**
 * StatusHQ checks every route `buddy hq:sync` finds, so a default route that
 * answers an unparameterised GET with anything but 2xx, 3xx, 401 or 403 has to
 * say what it answers, or every app reports it down. The passkey options route
 * refuses a request without an email (422), and the OAuth discovery documents
 * are 404 while the provider is off.
 */
describe('the auth routes StatusHQ checks', () => {
  test('expect what the routes really answer', async () => {
    const { listRegisteredRoutes } = await import('@stacksjs/router')
    await import('../../../defaults/routes/auth')
    const routes = listRegisteredRoutes().map(r => ({ method: r.method, path: r.path, name: r.name, middleware: r.middleware, monitor: r.monitor }))
    const { checks, skipped } = buildRouteManifest(routes)

    expect(checks.find(c => c.path === '/generate-authentication-options')).toMatchObject({ method: 'GET', expect: ['422'] })

    // The provider is off unless config.auth.oauthProvider.enabled is true.
    for (const path of ['/.well-known/jwks.json', '/.well-known/openid-configuration']) {
      expect(checks.find(c => c.path === path)).toBeUndefined()
      expect(skipped.find(s => s.path === path)).toBeDefined()
    }
  })

  test('no hourly or daily limit is spent before the caller is known', async () => {
    // `.rateLimit()` counts signed-out requests by address, so the checks
    // themselves would use up a few an hour and then report the route down.
    const { listRegisteredRoutes } = await import('@stacksjs/router')
    await import('../../../defaults/routes/auth')
    const exported = listRegisteredRoutes().find(r => r.path === '/me/data-export')
    expect(exported?.middleware).toEqual(expect.arrayContaining(['auth', 'throttle:3,1h']))
    expect(exported?.rateLimit).toBeUndefined()
  })

  test('the passkey options route answers a probe with 422', async () => {
    const { default: action } = await import('../../../defaults/app/Actions/Auth/GenerateAuthenticationAction')
    expect(action.method).toBe('GET')
    const response = await action.handle({ get: () => undefined } as any) as Response
    expect(response.status).toBe(422)
  })
})
