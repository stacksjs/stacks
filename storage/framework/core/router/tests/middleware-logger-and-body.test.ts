import { describe, expect, it } from 'bun:test'
import LoggerMiddleware from '../../../defaults/app/Middleware/Logger'
import { createCsrfCookie, createStacksRouter, csrfCookieToken } from '../src'

describe('router CSRF exports, Logger middleware, and getJsonBody()', () => {
  it('exports createCsrfCookie and csrfCookieToken directly from @stacksjs/router', () => {
    const token = 'a'.repeat(64)
    const req = new Request('https://shop.example.com/cart', {
      headers: { cookie: `X-CSRF-Token=${token}` },
    })
    expect(csrfCookieToken(req)).toBe(token)
    const cookie = createCsrfCookie(req, token)
    expect(cookie).toContain(`X-CSRF-Token=${token}`)
    expect(cookie).toContain('; Secure')
  })

  it('propagates X-Request-Id and registers structured _afterResponse timing in Logger middleware', async () => {
    const req = new Request('http://localhost:3000/api/orders', {
      method: 'POST',
      headers: { 'x-request-id': 'req-abc-123' },
    }) as any

    await LoggerMiddleware.handle(req)
    expect(req._requestId).toBe('req-abc-123')
    expect(req._responseHeaders?.['X-Request-Id']).toBe('req-abc-123')
    expect(Array.isArray(req._afterResponse)).toBe(true)
    expect(req._afterResponse.length).toBe(1)

    // Invoke afterResponse hook to ensure structured logging does not throw
    expect(() => req._afterResponse[0]({ status: 201, durationMs: 12.34 })).not.toThrow()
  })

  it('returns only JSON body fields from request.getJsonBody() without path param pollution', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false })
    router.post('/items/{id}', (req) => {
      const body = req.getJsonBody?.<{ name?: string, id?: unknown }>() ?? {}
      return Response.json({
        paramId: req.getParam('id'),
        allId: req.all?.().id,
        bodyKeys: Object.keys(body),
        bodyName: body.name,
        bodyId: body.id ?? null,
      })
    }).skipCsrf()

    const server = await router.serve({ hostname: '127.0.0.1', port: 0 })
    try {
      const res = await fetch(`${server.url}items/42?extra=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Widget' }),
      })
      expect(res.status).toBe(200)
      const data = await res.json() as Record<string, unknown>
      expect(data.paramId).toBe('42')
      expect(data.allId).toBe('42')
      expect(data.bodyKeys).toEqual(['name'])
      expect(data.bodyName).toBe('Widget')
      expect(data.bodyId).toBeNull()
    }
    finally {
      await server.stop(true)
    }
  })
})
