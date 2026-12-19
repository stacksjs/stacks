import { afterEach, describe, expect, test } from 'bun:test'
import { config } from '@stacksjs/config'
import AuthorDestroyAction from '../../storage/framework/defaults/app/Actions/Cms/AuthorDestroyAction'
import CommentDestroyAction from '../../storage/framework/defaults/app/Actions/Cms/CommentDestroyAction'
import PostDestroyAction from '../../storage/framework/defaults/app/Actions/Cms/PostDestroyAction'
import PostUpdateAction from '../../storage/framework/defaults/app/Actions/Cms/PostUpdateAction'
import PermissionDestroyAction from '../../storage/framework/defaults/app/Actions/Dashboard/Rbac/PermissionDestroyAction'
import PermissionStoreAction from '../../storage/framework/defaults/app/Actions/Dashboard/Rbac/PermissionStoreAction'
import RoleStoreAction from '../../storage/framework/defaults/app/Actions/Dashboard/Rbac/RoleStoreAction'
import EncryptCookies from '../../storage/framework/defaults/app/Middleware/EncryptCookies'
import TrustHosts, { createTrustHostsMiddleware, resolveTrustedHostPatterns } from '../../storage/framework/defaults/app/Middleware/TrustHosts'

describe('defaults middleware and actions security hardening', () => {
  const origAppEnv = process.env.APP_ENV
  const origAppUrl = process.env.APP_URL
  const origConfigUrl = config.app.url
  const origConfigEnv = config.app.env

  afterEach(() => {
    if (origAppEnv === undefined)
      delete process.env.APP_ENV
    else
      process.env.APP_ENV = origAppEnv
    if (origAppUrl === undefined)
      delete process.env.APP_URL
    else
      process.env.APP_URL = origAppUrl
    config.app.url = origConfigUrl
    config.app.env = origConfigEnv
  })

  test('EncryptCookies strips tampered and plaintext non-exempt cookies from request.cookies', async () => {
    const req = new Request('http://localhost/profile', {
      headers: { cookie: 'role=admin; tampered=not-valid-ciphertext; csrf-token=keep-me' },
    }) as Request & { cookies?: Record<string, string>, _middlewareParams?: Record<string, string> }
    req.cookies = { role: 'admin', tampered: 'not-valid-ciphertext', 'csrf-token': 'keep-me' }

    await EncryptCookies.handle(req as never)
    expect(req.cookies).toEqual({ 'csrf-token': 'keep-me' })

    const onlyForged = new Request('http://localhost/profile', {
      headers: { cookie: 'role=admin' },
    }) as Request & { cookies?: Record<string, string> }
    onlyForged.cookies = { role: 'admin' }
    await EncryptCookies.handle(onlyForged as never)
    expect(onlyForged.cookies).toEqual({})
  })

  test('TrustHosts parses scheme-less APP_URL and fails closed in production when zero patterns resolve', async () => {
    process.env.APP_ENV = 'production'
    config.app.env = 'production'
    config.app.url = 'myapp.example.com'
    process.env.APP_URL = 'myapp.example.com'
    const patterns = resolveTrustedHostPatterns({})
    expect(patterns).toContain('myapp.example.com')
    expect(patterns).toContain('*.myapp.example.com')

    config.app.url = ''
    process.env.APP_URL = ''
    const mw = createTrustHostsMiddleware({})
    const res = await mw(new Request('https://evil.example.com/', { headers: { host: 'evil.example.com' } }), () => new Response('ok'))
    expect(res.status).toBe(400)
    expect(() => TrustHosts.handle(new Request('https://evil.example.com/', { headers: { host: 'evil.example.com' } }) as never)).toThrow()
  })

  test('default CMS mutating/destructive actions require authentication', async () => {
    const anonReq = {
      user: async () => null,
      validate: async () => {},
      getParam: () => '1',
      only: () => ({}),
    }
    expect(((await PostUpdateAction.handle(anonReq as never)) as Response).status).toBe(401)
    expect(((await PostDestroyAction.handle(anonReq as never)) as Response).status).toBe(401)
    expect(((await CommentDestroyAction.handle(anonReq as never)) as Response).status).toBe(401)
    expect(((await AuthorDestroyAction.handle(anonReq as never)) as Response).status).toBe(401)
  })

  test('Dashboard RBAC RoleStoreAction, PermissionStoreAction, and PermissionDestroyAction enforce requireDashboardAdmin', async () => {
    process.env.APP_ENV = 'production'
    config.app.env = 'production'
    const anonReq = {
      user: async () => null,
      all: () => ({ name: 'hacked' }),
      getParam: () => 'posts.delete',
      get: () => 'web',
    }
    expect(((await RoleStoreAction.handle(anonReq as never)) as Response).status).toBe(401)
    expect(((await PermissionStoreAction.handle(anonReq as never)) as Response).status).toBe(401)
    expect(((await PermissionDestroyAction.handle(anonReq as never)) as Response).status).toBe(401)
  })
})
