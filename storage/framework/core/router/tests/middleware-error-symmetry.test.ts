import { afterEach, describe, expect, it } from 'bun:test'
import process from 'node:process'
import { config, openFormFlash } from '@stacksjs/config'
import { Exceptions } from '@stacksjs/error-handling/exceptions'
import { resetRateLimiters } from '../src/rate-limit'
import { signUrl } from '../src/signed-url'
import { createStacksRouter } from '../src/stacks-router'

function extractCookieValue(setCookie: string | null, name: string): string | null {
  if (!setCookie)
    return null
  const prefix = `${name}=`
  const idx = setCookie.indexOf(prefix)
  if (idx === -1)
    return null
  const rest = setCookie.slice(idx + prefix.length)
  const semi = rest.indexOf(';')
  return semi === -1 ? rest : rest.slice(0, semi)
}

describe('session/HTML and JSON/API error symmetry across middleware and actions', () => {
  const savedAppEnv = process.env.APP_ENV
  const savedSignedSecret = process.env.STACKS_SIGNED_URL_SECRET
  const savedAppKey = (config.app as { key?: string }).key

  afterEach(() => {
    if (savedAppEnv === undefined)
      delete process.env.APP_ENV
    else
      process.env.APP_ENV = savedAppEnv
    if (savedSignedSecret === undefined)
      delete process.env.STACKS_SIGNED_URL_SECRET
    else
      process.env.STACKS_SIGNED_URL_SECRET = savedSignedSecret
    ;(config.app as { key?: string }).key = savedAppKey
    Exceptions.reset()
    resetRateLimiters()
  })

  it('renders HTML 403 for browser GET and 303 form-flash for HTML form POST when action.authorize() returns false', async () => {
    process.env.APP_ENV = 'production'
    ;(config.app as { key?: string }).key = 'test-signing-key-32-chars-minimum'

    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    router.get('/secret-page', {
      authorize: () => false,
      handle: () => ({ ok: true }),
    })
    router.post('/secret-form', {
      authorize: () => false,
      handle: () => ({ ok: true }),
    })

    // Browser navigation gets HTML 403 (not raw JSON)
    const htmlRes = await router.handleRequest(new Request('http://localhost/secret-page', {
      headers: { Accept: 'text/html' },
    }))
    expect(htmlRes.status).toBe(403)
    expect(htmlRes.headers.get('content-type')).toContain('text/html')

    // Browser HTML form POST redirects 303 back with signed form-flash cookie
    const formRes = await router.handleRequest(new Request('http://localhost/secret-form', {
      method: 'POST',
      headers: {
        'Accept': 'text/html',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer': 'http://localhost/settings',
      },
      body: 'display_name=Ada',
    }))
    expect(formRes.status).toBe(303)
    expect(formRes.headers.get('location')).toBe('/settings')
    const sealed = extractCookieValue(formRes.headers.get('set-cookie'), 'stacks_form_flash')
    const opened = openFormFlash(sealed, 'test-signing-key-32-chars-minimum', '/settings')
    expect(opened?.formError).toContain('not allowed')
    expect(opened?.old).toEqual({ display_name: 'Ada' })

    // API JSON client gets standard JSON 403 envelope
    const jsonRes = await router.handleRequest(new Request('http://localhost/secret-page', {
      headers: { Accept: 'application/json' },
    }))
    expect(jsonRes.status).toBe(403)
    expect(jsonRes.headers.get('content-type')).toBe('application/json')
    const jsonBody = await jsonRes.json()
    expect(jsonBody.status).toBe(403)
    expect(jsonBody.message).toBe('Forbidden')
  })

  it('renders HTML 410/401 for browser clicks on expired/invalid Signed URLs and JSON for API callers', async () => {
    process.env.APP_ENV = 'production'
    process.env.STACKS_SIGNED_URL_SECRET = 'signed-url-test-secret-32-bytes-ok'

    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    router.get('/verify-email', () => ({ verified: true })).middleware('signed')

    const expiredUrl = signUrl('http://localhost/verify-email', { ttl: -10 })

    const htmlRes = await router.handleRequest(new Request(expiredUrl, {
      headers: { Accept: 'text/html' },
    }))
    expect(htmlRes.status).toBe(410)
    expect(htmlRes.headers.get('content-type')).toContain('text/html')

    const jsonRes = await router.handleRequest(new Request(expiredUrl, {
      headers: { Accept: 'application/json' },
    }))
    expect(jsonRes.status).toBe(410)
    const body = await jsonRes.json()
    expect(body.status).toBe(410)
    expect(body.details?.code).toBe('expired')
  })

  it('redirects HTML form POSTs with 303 + form-flash + Retry-After when throttled or rate-limited', async () => {
    process.env.APP_ENV = 'production'
    ;(config.app as { key?: string }).key = 'test-signing-key-32-chars-minimum'

    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    router.post('/limited-form', () => ({ ok: true })).rateLimit(1, 60)

    const makeFormReq = () => new Request('http://localhost/limited-form', {
      method: 'POST',
      headers: {
        'Accept': 'text/html',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer': 'http://localhost/contact',
      },
      body: 'email=ada@example.com',
    })

    const first = await router.handleRequest(makeFormReq())
    expect(first.status).toBe(200)

    const limited = await router.handleRequest(makeFormReq())
    expect(limited.status).toBe(303)
    expect(limited.headers.get('location')).toBe('/contact')
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(limited.headers.get('x-request-id')).toBeTruthy()
    const sealed = extractCookieValue(limited.headers.get('set-cookie'), 'stacks_form_flash')
    const opened = openFormFlash(sealed, 'test-signing-key-32-chars-minimum', '/contact')
    expect(opened?.formError).toContain('Too many requests')
    expect(opened?.old).toEqual({ email: 'ada@example.com' })
  })

  it('stamps X-Request-ID on early malformed JSON body-parse 400 errors', async () => {
    process.env.APP_ENV = 'production'
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    router.post('/json-endpoint', () => ({ ok: true }))

    const res = await router.handleRequest(new Request('http://localhost/json-endpoint', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: '{invalid-json',
    }))
    expect(res.status).toBe(400)
    expect(res.headers.get('x-request-id')).toBeTruthy()
    expect(res.headers.get('cache-control')).toBe('private, no-store')
  })
})
