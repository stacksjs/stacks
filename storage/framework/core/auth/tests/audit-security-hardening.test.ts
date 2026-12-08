import { afterEach, describe, expect, test } from 'bun:test'
import { config } from '@stacksjs/config'
import { Auth } from '../src/authentication'
import { createJwksResponse, getDefaultOidcSigningKey, resetDefaultOidcSigningKey } from '../src/oauth-oidc'
import { stxPageAuthMiddleware } from '../src/page-gate'
import { createRememberToken, MemoryRememberTokenStore, parseRememberCookie } from '../src/remember-me'

describe('auth audit security hardening', () => {
  const origAppEnv = process.env.APP_ENV
  const origNodeEnv = process.env.NODE_ENV
  const origOidcJwk = process.env.OIDC_SIGNING_PRIVATE_JWK
  const origAuthDefault = (config.auth as { default?: string }).default

  afterEach(() => {
    process.env.APP_ENV = origAppEnv
    process.env.NODE_ENV = origNodeEnv
    if (origOidcJwk === undefined) delete process.env.OIDC_SIGNING_PRIVATE_JWK
    else process.env.OIDC_SIGNING_PRIVATE_JWK = origOidcJwk
    ;(config.auth as { default?: string }).default = origAuthDefault
    Auth.shouldUse(undefined)
    resetDefaultOidcSigningKey()
  })

  test('formatRememberSetCookie rejects cookie attribute/header injection and encodes value safely', async () => {
    const store = new MemoryRememberTokenStore()
    await expect(createRememberToken(1, { store, cookieName: 'bad;name' })).rejects.toThrow(/Invalid remember cookie name/i)
    await expect(createRememberToken(1, { store, path: '/; Secure; Evil=1' })).rejects.toThrow(/Invalid remember cookie path/i)
    await expect(createRememberToken(1, { store, domain: 'example.com\r\nX-Injected: 1' })).rejects.toThrow(/Invalid remember cookie domain/i)

    const issued = await createRememberToken('user;admin=1', { store, secure: true })
    expect(issued.setCookie).not.toContain('user;admin=1')
    const parsed = parseRememberCookie(issued.setCookie)
    expect(parsed?.userId).toBe('user;admin=1')
  })

  test('stxPageAuthMiddleware does not fall through invalid auth-token to session_id', async () => {
    const { auth } = stxPageAuthMiddleware({
      validate: async () => undefined,
    })
    const res = await auth(new Request('http://localhost/dashboard'), {
      cookies: { 'auth-token': 'revoked-token', 'session_id': 'some-session' },
      url: new URL('http://localhost/dashboard'),
      redirect: (to: string) => new Response(null, { status: 302, headers: { Location: to } }),
    } as never)
    expect(res).toBeInstanceOf(Response)
    expect((res as Response).status).toBe(302)
  })

  test('Auth.defaultGuard reads config.auth.default', () => {
    Auth.shouldUse(undefined)
    ;(config.auth as { default?: string }).default = 'web'
    expect(Auth.defaultGuard()).toBe('web')
  })

  test('getDefaultOidcSigningKey fails closed in production and createJwksResponse sends no-store for ephemeral dev keys', async () => {
    delete process.env.OIDC_SIGNING_PRIVATE_JWK
    process.env.APP_ENV = 'production'
    resetDefaultOidcSigningKey()
    await expect(getDefaultOidcSigningKey()).rejects.toThrow(/OIDC_SIGNING_PRIVATE_JWK/)

    process.env.APP_ENV = 'development'
    resetDefaultOidcSigningKey()
    const jwksRes = await createJwksResponse()
    expect(jwksRes.headers.get('Cache-Control')).toBe('no-store')
  })
})
