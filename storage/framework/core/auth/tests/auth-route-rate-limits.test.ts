import { describe, expect, test } from 'bun:test'

/**
 * Every route a signed-out visitor or a session can hit to sign in, sign up,
 * verify, reset or sign out is rate limited, and the limit is visible on the
 * route list, so an app can check its own overrides keep one.
 */
describe('the auth routes are rate limited', () => {
  test('sign-in, sign-up, verification, reset and sign-out each carry a limit', async () => {
    const { listRegisteredRoutes } = await import('@stacksjs/router')
    await import('../../../defaults/routes/auth')
    const routes = listRegisteredRoutes()
    const limitOf = (method: string, path: string) => routes.find(r => r.method === method && r.path === path)?.rateLimit

    expect(limitOf('POST', '/login')).toEqual({ max: 5, windowSeconds: 60 })
    expect(limitOf('POST', '/register')).toEqual({ max: 3, windowSeconds: 60 })
    expect(limitOf('GET', '/verify-email/{id}/{token}')).toEqual({ max: 10, windowSeconds: 60 })
    expect(limitOf('POST', '/email/verification-notification')).toEqual({ max: 3, windowSeconds: 60 })
    expect(limitOf('POST', '/password/forgot')).toEqual({ max: 3, windowSeconds: 60 })
    expect(limitOf('POST', '/password/reset')).toEqual({ max: 5, windowSeconds: 60 })
    expect(limitOf('POST', '/logout')).toEqual({ max: 30, windowSeconds: 60 })
    expect(limitOf('POST', '/logout-all')).toEqual({ max: 10, windowSeconds: 60 })
  })

  test('a route without a limit reports none', async () => {
    const { listRegisteredRoutes } = await import('@stacksjs/router')
    await import('../../../defaults/routes/auth')
    const me = listRegisteredRoutes().find(r => r.method === 'GET' && r.path === '/me')
    expect(me).toBeDefined()
    expect(me).not.toHaveProperty('rateLimit')
  })
})
