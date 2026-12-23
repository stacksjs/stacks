import { afterEach, describe, expect, it } from 'bun:test'
import process from 'node:process'
import { createPasswordConfirmMiddleware } from '@stacksjs/auth/password-confirm'
import { Exceptions } from '@stacksjs/error-handling/exceptions'
import { HttpError } from '@stacksjs/error-handling/http-error'
import { createErrorResponse, createNotFoundResponse } from '../src/error-handler'
import { createStacksRouter, provideMiddleware } from '../src/stacks-router'

describe('error negotiation, envelope consistency, and Set-Cookie preservation', () => {
  const savedAppEnv = process.env.APP_ENV
  const savedNodeEnv = process.env.NODE_ENV

  afterEach(() => {
    if (savedAppEnv === undefined)
      delete process.env.APP_ENV
    else
      process.env.APP_ENV = savedAppEnv
    if (savedNodeEnv === undefined)
      delete process.env.NODE_ENV
    else
      process.env.NODE_ENV = savedNodeEnv
    Exceptions.reset()
  })

  it('keeps error.details at the exact same top-level path in dev and prod (no errorDetails nesting)', async () => {
    const err = new HttpError(403, 'Email not verified.', {
      code: 'email_not_verified',
      resend_url: '/email/verification-notification',
    })
    const req = new Request('http://localhost/dashboard', { headers: { Accept: 'application/json' } })

    process.env.APP_ENV = 'development'
    const devRes = await createErrorResponse(err, req, { handlerPath: 'Actions/Dashboard' })
    const devBody = await devRes.json()
    expect(devRes.status).toBe(403)
    expect(devBody.details).toEqual({
      code: 'email_not_verified',
      resend_url: '/email/verification-notification',
    })
    expect(devBody.debug?.handler).toBe('Actions/Dashboard')
    expect(devRes.headers.get('cache-control')).toBe('private, no-store')

    process.env.APP_ENV = 'production'
    const prodRes = await createErrorResponse(err, req, { handlerPath: 'Actions/Dashboard' })
    const prodBody = await prodRes.json()
    expect(prodRes.status).toBe(403)
    expect(prodBody.details).toEqual({
      code: 'email_not_verified',
      resend_url: '/email/verification-notification',
    })
    expect(prodBody.debug).toBeUndefined()
    expect(prodRes.headers.get('cache-control')).toBe('private, no-store')
  })

  it('honors Exceptions.renderable() and application/problem+json in production createNotFoundResponse()', async () => {
    process.env.APP_ENV = 'production'

    const problemRes = await createNotFoundResponse('/missing', new Request('http://localhost/missing', {
      headers: { Accept: 'application/problem+json' },
    }))
    expect(problemRes.status).toBe(404)
    expect(problemRes.headers.get('content-type')).toContain('application/problem+json')
    expect(problemRes.headers.get('cache-control')).toBe('private, no-store')

    Exceptions.renderable((err) => {
      if ((err as { status?: number }).status === 404)
        return Response.json({ custom404: true }, { status: 404 })
    })
    const customRes = await createNotFoundResponse('/missing', new Request('http://localhost/missing', {
      headers: { Accept: 'application/json' },
    }))
    expect(customRes.status).toBe(404)
    expect(await customRes.json()).toEqual({ custom404: true })
  })

  it('does not append duplicate request_id onto RFC 9457 Problem Details carrying requestId', async () => {
    process.env.APP_ENV = 'production'
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    router.get('/problem-endpoint', () => {
      throw new HttpError(409, 'Conflict detected', { code: 'duplicate_order' })
    })

    const res = await router.handleRequest(new Request('http://localhost/problem-endpoint', {
      headers: { Accept: 'application/problem+json' },
    }))
    expect(res.status).toBe(409)
    expect(res.headers.get('content-type')).toContain('application/problem+json')
    const body = await res.json()
    expect(body.code).toBe('duplicate_order')
    expect(body.requestId).toBe(res.headers.get('X-Request-ID'))
    expect(body.request_id).toBeUndefined()
  })

  it('refreshes a previous Problem Details request ID without adding a second spelling', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    router.get('/previous-problem', () => Response.json({ title: 'Conflict', requestId: 'previous' }, {
      status: 409,
      headers: { 'Content-Type': 'application/problem+json' },
    }))
    const response = await router.handleRequest(new Request('http://localhost/previous-problem'))
    const requestId = response.headers.get('X-Request-ID')
    expect(requestId).toBeTruthy()
    expect(requestId).not.toBe('previous')
    expect(await response.json()).toEqual({ title: 'Conflict', requestId })
  })

  it('keeps the `request_id` spelling of an app that documents it in its Problem Details', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    const problem = (body: Record<string, unknown>) => Response.json(body, { status: 400, headers: { 'Content-Type': 'application/problem+json' } })
    router.get('/snake-problem', () => problem({ title: 'Invalid parameter', request_id: 'previous' }))
    router.get('/bare-problem', () => problem({ title: 'Invalid parameter' }))

    const snake = await router.handleRequest(new Request('http://localhost/snake-problem'))
    const snakeId = snake.headers.get('X-Request-ID')
    expect(snakeId).toBeTruthy()
    expect(snakeId).not.toBe('previous')
    expect(await snake.json()).toEqual({ title: 'Invalid parameter', request_id: snakeId })

    const bare = await router.handleRequest(new Request('http://localhost/bare-problem'))
    expect(await bare.json()).toEqual({ title: 'Invalid parameter', requestId: bare.headers.get('X-Request-ID') })
  })

  it('appends middleware Set-Cookie headers instead of overwriting existing response cookies', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    provideMiddleware({
      CookieAppender: async () => ({
        default: {
          handle(req: { _responseHeaders?: Record<string, string | string[]> }) {
            req._responseHeaders = {
              'Set-Cookie': ['remember_a=1; Path=/', 'remember_b=2; Path=/'],
            }
          },
        },
      }),
    })
    router.get('/multi-cookie', () => {
      const headers = new Headers({ 'Content-Type': 'application/json' })
      headers.append('Set-Cookie', 'session_id=abc; Path=/')
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers })
    }).middleware('CookieAppender')

    const res = await router.handleRequest(new Request('http://localhost/multi-cookie', {
      headers: { Accept: 'application/json' },
    }))
    expect(res.status).toBe(200)
    const cookies = res.headers.getSetCookie()
    expect(cookies).toContain('session_id=abc; Path=/')
    expect(cookies).toContain('remember_a=1; Path=/')
    expect(cookies).toContain('remember_b=2; Path=/')
  })

  it('honors Accept q=0 exclusions in password.confirm middleware', async () => {
    const guard = createPasswordConfirmMiddleware({ redirectTo: '/confirm-password' })
    const res = await guard(
      new Request('http://localhost/settings/billing', {
        headers: { Accept: 'text/html, application/json;q=0' },
      }),
      () => new Response('ok'),
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/confirm-password?redirect=%2Fsettings%2Fbilling')
  })
})
