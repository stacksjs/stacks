import type { EnhancedRequest } from '@stacksjs/bun-router'
import { afterEach, describe, expect, it } from 'bun:test'
import {
  createRememberToken,
  getDefaultRememberTokenStore,
  MemoryRememberTokenStore,
  setDefaultRememberTokenStore,
  verifyRememberCookie,
} from '@stacksjs/auth/remember-me'
import { createHttpErrorHandler, errorMiddleware, HttpError, renderHttpError } from '../../error-handling/src/http'
import GuestMiddleware from '../../../defaults/app/Middleware/Guest'
import {
  createIdempotencyMiddleware,
  createTrustHostsMiddleware,
  MemoryIdempotencyStore,
} from '../src/http-middleware'
import { enhanceRequest } from '../src/stacks-router'

const originalRememberStore = getDefaultRememberTokenStore()

afterEach(() => {
  setDefaultRememberTokenStore(originalRememberStore)
})

describe('Guest middleware, http-middleware factories, and HttpErrorHandler negotiation', () => {
  it('Guest middleware redirects HTML browser GET navigations to / and throws 403 for API and non-GET requests', async () => {
    const htmlGet = enhanceRequest(new Request('https://example.test/login', {
      method: 'GET',
      headers: { Accept: 'text/html,application/xhtml+xml' },
    }) as EnhancedRequest)
    htmlGet._authenticatedUser = { id: 1, email: 'user@example.test' }

    let thrownHtml: unknown
    try {
      await GuestMiddleware.handle(htmlGet as never)
    }
    catch (err) {
      thrownHtml = err
    }

    expect(thrownHtml).toBeInstanceOf(Response)
    const redirectRes = thrownHtml as Response
    expect(redirectRes.status).toBe(302)
    expect(redirectRes.headers.get('location')).toBe('/')
    expect(redirectRes.headers.get('cache-control')).toBe('private, no-store')
    expect(redirectRes.headers.get('x-content-type-options')).toBe('nosniff')

    // API GET request still gets 403 HttpError
    const apiGet = enhanceRequest(new Request('https://example.test/login', {
      method: 'GET',
      headers: { Accept: 'application/json' },
    }) as EnhancedRequest)
    apiGet._authenticatedUser = { id: 1, email: 'user@example.test' }
    await expect(GuestMiddleware.handle(apiGet as never)).rejects.toMatchObject({
      status: 403,
      message: 'You are already authenticated.',
    })

    // HTML POST request still gets 403 HttpError
    const htmlPost = enhanceRequest(new Request('https://example.test/login', {
      method: 'POST',
      headers: { Accept: 'text/html' },
    }) as EnhancedRequest)
    htmlPost._authenticatedUser = { id: 1, email: 'user@example.test' }
    await expect(GuestMiddleware.handle(htmlPost as never)).rejects.toMatchObject({
      status: 403,
    })
  })

  it('Guest middleware detects remember-me authenticated visitors without rotating the token', async () => {
    const store = new MemoryRememberTokenStore()
    setDefaultRememberTokenStore(store)
    const created = await createRememberToken(42, { store })

    const req = enhanceRequest(new Request('https://example.test/login', {
      method: 'GET',
      headers: {
        Accept: 'text/html',
        Cookie: created.cookie,
      },
    }) as EnhancedRequest)

    let thrown: unknown
    try {
      await GuestMiddleware.handle(req as never)
    }
    catch (err) {
      thrown = err
    }

    expect(thrown).toBeInstanceOf(Response)
    expect((thrown as Response).status).toBe(302)
    expect((thrown as Response).headers.get('location')).toBe('/')
    // Looking at a guest page used to spend the token, signing the visitor out.
    expect((await verifyRememberCookie(created.cookie, store, { rotate: false })).valid).toBe(true)
  })

  it('createTrustHostsMiddleware negotiates JSON envelope, RFC 9457 Problem Details, and HTML with security headers', async () => {
    const mw = createTrustHostsMiddleware({ hosts: ['trusted.example.com'] })
    const next = async () => new Response('ok')

    const jsonRes = await mw(enhanceRequest(new Request('https://evil.test/items', {
      headers: { Host: 'evil.test', Accept: 'application/json' },
    }) as EnhancedRequest), next)
    expect(jsonRes?.status).toBe(400)
    expect(jsonRes?.headers.get('cache-control')).toBe('private, no-store')
    expect(jsonRes?.headers.get('x-content-type-options')).toBe('nosniff')
    const jsonBody = await jsonRes!.json() as Record<string, unknown>
    expect(jsonBody).toMatchObject({
      error: 'Bad Request',
      message: 'Untrusted Host header',
      status: 400,
    })
    expect(typeof jsonBody.timestamp).toBe('string')

    const problemRes = await mw(enhanceRequest(new Request('https://evil.test/items', {
      headers: { Host: 'evil.test', Accept: 'application/problem+json' },
    }) as EnhancedRequest), next)
    expect(problemRes?.status).toBe(400)
    expect(problemRes?.headers.get('content-type')).toContain('application/problem+json')
    expect(problemRes?.headers.get('cache-control')).toBe('private, no-store')
    expect(problemRes?.headers.get('x-content-type-options')).toBe('nosniff')
    const problemBody = await problemRes!.json() as Record<string, unknown>
    expect(problemBody).toMatchObject({
      title: 'Bad Request',
      status: 400,
      detail: 'Untrusted Host header',
      instance: '/items',
    })

    const htmlRes = await mw(enhanceRequest(new Request('https://evil.test/items', {
      headers: { Host: 'evil.test', Accept: 'text/html' },
    }) as EnhancedRequest), next)
    expect(htmlRes?.status).toBe(400)
    expect(htmlRes?.headers.get('content-type')).toContain('text/html')
    expect(htmlRes?.headers.get('cache-control')).toBe('private, no-store')
    expect(htmlRes?.headers.get('x-frame-options')).toBe('DENY')
    expect(await htmlRes!.text()).toContain('Untrusted Host header')
  })

  it('createIdempotencyMiddleware negotiates 422 and 409 errors in JSON, Problem Details, and HTML with no-store headers', async () => {
    const store = new MemoryIdempotencyStore()
    const mw = createIdempotencyMiddleware({ store, ttlSeconds: 60 })

    // Prime completed key
    const first = enhanceRequest(new Request('https://example.test/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-neg-1' },
      body: JSON.stringify({ amount: 100 }),
    }) as EnhancedRequest)
    expect((await mw(first, async () => Response.json({ ok: true }, { status: 201 })))?.status).toBe(201)

    // Payload mismatch with Accept: application/problem+json -> 422 Problem Details
    const mismatchProblem = enhanceRequest(new Request('https://example.test/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/problem+json',
        'Idempotency-Key': 'idem-neg-1',
      },
      body: JSON.stringify({ amount: 999 }),
    }) as EnhancedRequest)
    const res422Problem = await mw(mismatchProblem, async () => Response.json({ nope: true }))
    expect(res422Problem?.status).toBe(422)
    expect(res422Problem?.headers.get('content-type')).toContain('application/problem+json')
    expect(res422Problem?.headers.get('cache-control')).toBe('private, no-store')
    expect(res422Problem?.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await res422Problem!.json()).toMatchObject({
      title: 'Unprocessable Entity',
      status: 422,
      instance: '/orders',
    })

    // Payload mismatch with Accept: text/html (form submission) -> 422 HTML
    const mismatchHtml = enhanceRequest(new Request('https://example.test/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'text/html',
        'Idempotency-Key': 'idem-neg-1',
      },
      body: 'amount=999',
    }) as EnhancedRequest)
    const res422Html = await mw(mismatchHtml, async () => new Response('ok'))
    expect(res422Html?.status).toBe(422)
    expect(res422Html?.headers.get('content-type')).toContain('text/html')
    expect(res422Html?.headers.get('cache-control')).toBe('private, no-store')
    expect(await res422Html!.text()).toContain('422 Unprocessable Entity')

    // Concurrent in-flight request -> 409 JSON envelope with status/timestamp/no-store
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const inFlightReq = enhanceRequest(new Request('https://example.test/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-neg-2' },
      body: JSON.stringify({ amount: 50 }),
    }) as EnhancedRequest)
    const dupReq = enhanceRequest(new Request('https://example.test/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-neg-2' },
      body: JSON.stringify({ amount: 50 }),
    }) as EnhancedRequest)
    const pending = mw(inFlightReq, async () => {
      await gate
      return Response.json({ ok: true }, { status: 201 })
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    const res409 = await mw(dupReq, async () => Response.json({ nope: true }))
    expect(res409?.status).toBe(409)
    expect(res409?.headers.get('cache-control')).toBe('private, no-store')
    expect(res409?.headers.get('x-content-type-options')).toBe('nosniff')
    const body409 = await res409!.json() as Record<string, unknown>
    expect(body409).toMatchObject({
      error: 'Conflict',
      status: 409,
    })
    expect(typeof body409.timestamp).toBe('string')
    release()
    await pending
  })

  it('HttpErrorHandler negotiates JSON and RFC 9457 Problem Details when Accept prefers them, hides prod 5xx details, and preserves HTML default', async () => {
    // 1. No Accept header -> HTML with Cache-Control and security headers
    const htmlRes = await renderHttpError(
      new HttpError(404, 'Not here'),
      new Request('https://example.test/missing'),
      { isDevelopment: false },
    )
    expect(htmlRes.status).toBe(404)
    expect(htmlRes.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(htmlRes.headers.get('cache-control')).toBe('private, no-store')
    expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(htmlRes.headers.get('x-frame-options')).toBe('DENY')

    // 2. Accept: application/json -> standard JSON envelope, prod 5xx masks message
    const prod500 = await errorMiddleware({ isDevelopment: false })(
      new Error('postgres://secret:pw@db/prod crashed'),
      new Request('https://example.test/api/orders', {
        headers: { Accept: 'application/json' },
      }),
    )
    expect(prod500.status).toBe(500)
    expect(prod500.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(prod500.headers.get('cache-control')).toBe('private, no-store')
    expect(prod500.headers.get('x-content-type-options')).toBe('nosniff')
    const prod500Body = await prod500.json() as Record<string, unknown>
    expect(prod500Body.error).toBe('Internal Server Error')
    expect(prod500Body.message).toBe('An unexpected error occurred.')
    expect(prod500Body.debug).toBeUndefined()

    // 3. RFC 9110 q= weights: application/json;q=0.9 beats text/html;q=0.5; dev includes debug.stack
    const devHandler = createHttpErrorHandler({ isDevelopment: true })
    devHandler.setRequest(new Request('https://example.test/orders', {
      headers: { Accept: 'text/html;q=0.5, application/json;q=0.9' },
    }))
    const dev422 = await devHandler.handle(new HttpError(422, 'Bad field', { field: 'email' }))
    expect(dev422.status).toBe(422)
    expect(dev422.headers.get('content-type')).toBe('application/json; charset=utf-8')
    const dev422Body = await dev422.json() as Record<string, unknown>
    expect(dev422Body).toMatchObject({
      error: 'Unprocessable Entity',
      message: 'Bad field',
      status: 422,
      details: { field: 'email' },
    })
    expect((dev422Body.debug as { stack?: string } | undefined)?.stack).toContain('Bad field')

    // 4. Accept: application/problem+json -> RFC 9457 Problem Details
    const problemRes = await renderHttpError(
      new HttpError(409, 'Version conflict'),
      new Request('https://example.test/api/orders/7', {
        headers: { Accept: 'application/problem+json' },
      }),
      { isDevelopment: false },
    )
    expect(problemRes.status).toBe(409)
    expect(problemRes.headers.get('content-type')).toContain('application/problem+json')
    expect(problemRes.headers.get('cache-control')).toBe('private, no-store')
    expect(problemRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await problemRes.json()).toMatchObject({
      title: 'Conflict',
      status: 409,
      detail: 'Version conflict',
      instance: '/api/orders/7',
    })
  })
})
