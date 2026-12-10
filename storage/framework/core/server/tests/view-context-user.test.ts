import { afterAll, describe, expect, it, mock } from 'bun:test'

/**
 * A view request's `auth` comes from the credentials it carries.
 *
 * `buildStxRequestContext` runs before any route middleware, so it cannot ask
 * for the user a middleware attached (`authenticatedUser`): there is none yet,
 * and every page read a guest. It asks `optionalRequestUser`, which reads the
 * bearer token, auth cookie or session off the request itself. The auth module
 * is stood in for here, so the test sees which of the two is asked.
 */

const asked: string[] = []

const actualAuth = { ...await import('@stacksjs/auth') }
mock.module('@stacksjs/auth', () => ({
  ...actualAuth,
  // What a middleware attached: never anything, this early.
  authenticatedUser: async () => {
    asked.push('authenticatedUser')
    return undefined
  },
  optionalRequestUser: async (request: Request) => {
    asked.push('optionalRequestUser')
    return request.headers.get('cookie')?.includes('auth-token=signed-in') ? { id: 7, name: 'Ada', email: 'ada@example.com' } : undefined
  },
}))
afterAll(() => mock.module('@stacksjs/auth', () => actualAuth))

const { buildStxRequestContext } = await import('../src/view-context')

describe('buildStxRequestContext default user', () => {
  it('resolves the visitor from the auth cookie on the raw request', async () => {
    asked.length = 0
    const ctx = await buildStxRequestContext(new Request('http://localhost:3000/dashboard', { headers: { cookie: 'auth-token=signed-in' } }), { flashKey: null })

    expect(asked).toEqual(['optionalRequestUser'])
    expect(ctx.auth).toEqual({ user: { id: 7, name: 'Ada', email: 'ada@example.com' }, check: true, guest: false, id: 7 })
  })

  it('is a guest without credentials', async () => {
    const ctx = await buildStxRequestContext(new Request('http://localhost:3000/dashboard'), { flashKey: null })

    expect(ctx.auth).toEqual({ user: null, check: false, guest: true, id: null })
  })
})
