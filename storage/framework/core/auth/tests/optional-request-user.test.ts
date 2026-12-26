import { afterAll, describe, expect, it, mock } from 'bun:test'

/**
 * optionalRequestUser: the signed-in visitor on a public route, resolved the
 * way the auth middleware resolves one, but nobody instead of a 401.
 */

const realSession = { ...await import('../src/session-auth') }
const realAuthentication = { ...await import('../src/authentication') }
const realPasswordChange = { ...await import('../src/password-change') }
afterAll(() => {
  mock.module('../src/session-auth', () => realSession)
  mock.module('../src/authentication', () => realAuthentication)
  mock.module('../src/password-change', () => realPasswordChange)
})

const ada = { id: 7, email: 'ada@example.com' }
const looked: string[] = []
mock.module('../src/session-auth', () => ({
  ...realSession,
  sessionUser: async (id: string) => { looked.push(`session:${id}`); return id === 'live-session' ? ada : undefined },
}))
mock.module('../src/authentication', () => ({
  ...realAuthentication,
  Auth: {
    ...realAuthentication.Auth,
    getUserFromToken: async (token: string) => { looked.push(`token:${token}`); return token === 'good-token' ? ada : undefined },
  },
}))

// Nobody here is held at a new password; the lookup reads `users`, which this file has none of.
mock.module('../src/password-change', () => ({ ...realPasswordChange, passwordChangePending: async () => false }))

const { optionalRequestUser } = await import('../src/middleware')
const visit = (headers: Record<string, string>) => ({ headers: new Headers(headers) })

describe('optionalRequestUser', () => {
  it('reads the session cookie a top-level navigation carries', async () => {
    looked.length = 0
    expect(await optionalRequestUser(visit({ cookie: 'session_id=live-session' }))).toBe(ada)
    expect(looked).toEqual(['session:live-session'])
  })

  it('prefers a bearer token, and an invalid one is nobody rather than the session', async () => {
    looked.length = 0
    expect(await optionalRequestUser(visit({ authorization: 'Bearer good-token' }))).toBe(ada)
    expect(await optionalRequestUser(visit({ authorization: 'Bearer forged', cookie: 'session_id=live-session' }))).toBeUndefined()
    expect(looked).toEqual(['token:good-token', 'token:forged'])
  })

  it('is nobody without a credential or with an expired session, and never throws', async () => {
    expect(await optionalRequestUser(visit({}))).toBeUndefined()
    expect(await optionalRequestUser(visit({ cookie: 'session_id=gone' }))).toBeUndefined()
  })

  it('uses a user the auth middleware already resolved', async () => {
    looked.length = 0
    const known = { id: 9 }
    expect(await optionalRequestUser({ _authenticatedUser: known, headers: new Headers({ cookie: 'session_id=live-session' }) })).toBe(known)
    expect(looked).toEqual([])
  })
})
