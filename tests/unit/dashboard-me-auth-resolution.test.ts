import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { Auth } from '@stacksjs/auth/authentication'
import * as authModule from '@stacksjs/auth'
import { createStacksRouter } from '@stacksjs/router'
import MeAction from '../../storage/framework/defaults/app/Actions/Dashboard/Auth/MeAction'

interface MePayload {
  user: { id: number, email: string } | null
  roles: string[]
  unauthenticated?: boolean
}

/**
 * `/api/dashboard/auth/me` runs without mandatory `auth` middleware so local
 * development works with no token. When a signed-in caller supplies a valid
 * bearer token on that soft-auth endpoint, MeAction must still resolve the
 * user and their real RBAC roles so role-gated sidebar rows reflect who is
 * actually signed in (stacksjs/stacks#3507).
 */
describe('Dashboard Auth MeAction soft-auth resolution (#3507)', () => {
  const spies: Array<{ mockRestore: () => void }> = []

  afterEach(() => {
    while (spies.length > 0)
      spies.pop()?.mockRestore()
  })

  it('preserves anonymous unauthenticated response when no token is supplied', async () => {
    const req = {
      user: async () => null,
      header: () => undefined,
      headers: new Headers(),
    }

    const body = await (MeAction as unknown as { handle: (r: unknown) => Promise<MePayload> }).handle(req)
    expect(body.user).toBeNull()
    expect(body.roles).toEqual([])
    expect(body.unauthenticated).toBe(true)
  })

  it('resolves signed-in user and RBAC roles from a valid Bearer token when request.user() is null', async () => {
    spies.push(spyOn(Auth, 'getUserFromToken').mockImplementation(async (token: string) => {
      if (token === 'customer-bearer-token')
        return { id: 42, name: 'Demo Customer', email: 'customer@example.test' } as never
      return null
    }))
    spies.push(spyOn(authModule, 'getUserRoles').mockImplementation(async (userId: number) => {
      return userId === 42 ? [{ id: 1, name: 'customer', slug: 'customer' }] as never : []
    }))

    const req = {
      user: async () => null,
      header: (name: string) => name.toLowerCase() === 'authorization' ? 'Bearer customer-bearer-token' : undefined,
      headers: new Headers({ authorization: 'Bearer customer-bearer-token' }),
    }

    const body = await (MeAction as unknown as { handle: (r: unknown) => Promise<MePayload> }).handle(req)
    expect(body.unauthenticated).toBeUndefined()
    expect(body.user).toMatchObject({ id: 42, email: 'customer@example.test' })
    expect(body.roles).toEqual(['customer'])
    expect(body.roles).not.toContain('admin')
  })

  it('resolves Bearer identity over a real HTTP dashboard route without auth middleware', async () => {
    spies.push(spyOn(Auth, 'getUserFromToken').mockImplementation(async (token: string) => {
      if (token === 'http-customer-token')
        return { id: 77, name: 'HTTP Customer', email: 'http-customer@example.test' } as never
      return null
    }))
    spies.push(spyOn(authModule, 'getUserRoles').mockImplementation(async (userId: number) => {
      return userId === 77 ? [{ id: 2, name: 'customer', slug: 'customer' }] as never : []
    }))

    const router = createStacksRouter()
    router.get('/api/dashboard/auth/me', (req: unknown) => (MeAction as unknown as { handle: (r: unknown) => Promise<unknown> }).handle(req))
    const server = await router.serve({ hostname: '127.0.0.1', port: 0 })

    try {
      const anonRes = await fetch(`${server.url}api/dashboard/auth/me`)
      expect(anonRes.status).toBe(200)
      const anonBody = await anonRes.json() as MePayload
      expect(anonBody.user).toBeNull()
      expect(anonBody.unauthenticated).toBe(true)

      const authRes = await fetch(`${server.url}api/dashboard/auth/me`, {
        headers: { authorization: 'Bearer http-customer-token' },
      })
      expect(authRes.status).toBe(200)
      const authBody = await authRes.json() as MePayload
      expect(authBody.unauthenticated).toBeUndefined()
      expect(authBody.user).toMatchObject({ id: 77, email: 'http-customer@example.test' })
      expect(authBody.roles).toEqual(['customer'])
    }
    finally {
      await server.stop(true)
    }
  })

  it('degrades cleanly to unauthenticated when Bearer token is invalid', async () => {
    spies.push(spyOn(Auth, 'getUserFromToken').mockImplementation(async () => null))

    const req = {
      user: async () => null,
      header: (name: string) => name.toLowerCase() === 'authorization' ? 'Bearer expired-or-bad' : undefined,
      headers: new Headers({ authorization: 'Bearer expired-or-bad' }),
    }

    const body = await (MeAction as unknown as { handle: (r: unknown) => Promise<MePayload> }).handle(req)
    expect(body.user).toBeNull()
    expect(body.roles).toEqual([])
    expect(body.unauthenticated).toBe(true)
  })
})
