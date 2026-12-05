import { afterEach, describe, expect, it } from 'bun:test'
import { createStacksRouter } from '../src/stacks-router'

const originalEnv = {
  NODE_ENV: process.env.NODE_ENV,
  APP_ENV: process.env.APP_ENV,
  STACKS_EXPOSE_ROUTES: process.env.STACKS_EXPOSE_ROUTES,
}

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined)
      delete process.env[key]
    else
      process.env[key] = value
  }
})

describe('GET /docs/api interactive Scalar OpenAPI docs route', () => {
  it('serves Scalar HTML pointing at /__openapi.json when authorized in local dev', async () => {
    process.env.APP_ENV = 'local'
    process.env.NODE_ENV = 'development'
    delete process.env.STACKS_EXPOSE_ROUTES

    const router = createStacksRouter().health()
    const res = await router.handleRequest(new Request('http://localhost/docs/api'))

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')

    const html = await res.text()
    expect(html).toContain('id="api-reference"')
    expect(html).toContain('data-url="/__openapi.json"')
    expect(html).toContain('@scalar/api-reference')
  })

  it('returns 404 disabled in production when STACKS_EXPOSE_ROUTES is unset or 1', async () => {
    process.env.APP_ENV = 'production'
    process.env.NODE_ENV = 'production'
    delete process.env.STACKS_EXPOSE_ROUTES

    const router = createStacksRouter().health()
    const resUnset = await router.handleRequest(new Request('https://app.example.com/docs/api'))
    expect(resUnset.status).toBe(404)
    expect(await resUnset.json()).toEqual({ error: 'disabled' })

    process.env.STACKS_EXPOSE_ROUTES = '1'
    const resFlag = await router.handleRequest(new Request('https://app.example.com/docs/api'))
    expect(resFlag.status).toBe(404)
    expect(await resFlag.json()).toEqual({ error: 'disabled' })
  })

  it('enforces token mode in production matching /__openapi.json authorization', async () => {
    process.env.APP_ENV = 'production'
    process.env.NODE_ENV = 'production'
    process.env.STACKS_EXPOSE_ROUTES = 'super-secret-docs-token'

    const router = createStacksRouter().health()

    // Missing token -> 404
    const missing = await router.handleRequest(new Request('https://app.example.com/docs/api'))
    expect(missing.status).toBe(404)

    // Wrong token -> 404
    const wrong = await router.handleRequest(new Request('https://app.example.com/docs/api', {
      headers: { 'x-stacks-routes-token': 'wrong-token' },
    }))
    expect(wrong.status).toBe(404)

    // Valid token via header -> 200 HTML
    const viaHeader = await router.handleRequest(new Request('https://app.example.com/docs/api', {
      headers: { 'x-stacks-routes-token': 'super-secret-docs-token' },
    }))
    expect(viaHeader.status).toBe(200)
    expect(await viaHeader.text()).toContain('data-url="/__openapi.json"')

    // Valid token via query param -> 200 HTML
    const viaQuery = await router.handleRequest(new Request('https://app.example.com/docs/api?token=super-secret-docs-token'))
    expect(viaQuery.status).toBe(200)
    expect(await viaQuery.text()).toContain('data-url="/__openapi.json"')
  })
})
