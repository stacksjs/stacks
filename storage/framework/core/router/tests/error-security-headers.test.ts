import { afterEach, beforeEach, expect, test } from 'bun:test'
import process from 'node:process'
import { config } from '@stacksjs/config'
import { createErrorResponse, createMiddlewareErrorResponse, createNotFoundResponse, createValidationErrorResponse } from '../src/error-handler'
import { __resetSecurityHeadersCache } from '../src/security-headers'
import { createStacksRouter } from '../src/stacks-router'

const envKeys = ['APP_ENV', 'NODE_ENV', 'STACKS_SECURITY_HEADERS_DISABLE', 'STACKS_CSP', 'STACKS_CSP_REPORT_ONLY'] as const
let saved: Record<string, string | undefined>
beforeEach(() => {
  saved = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))
  process.env.APP_ENV = 'production'
  delete process.env.STACKS_SECURITY_HEADERS_DISABLE
  process.env.STACKS_CSP = "default-src 'self'"
  delete process.env.STACKS_CSP_REPORT_ONLY
  __resetSecurityHeadersCache()
})
afterEach(() => {
  for (const key of envKeys) {
    if (saved[key] === undefined)
      delete process.env[key]
    else
      process.env[key] = saved[key]
  }
  __resetSecurityHeadersCache()
})

async function errorResponses() {
  const api = new Request('http://localhost/missing', { headers: { accept: 'application/json' } })
  const browser = new Request('http://localhost/missing', { headers: { accept: 'text/html' } })
  return Promise.all([
    createErrorResponse(new Error('internal detail'), api),
    createMiddlewareErrorResponse(Object.assign(new Error('denied'), { status: 403 }), api),
    createMiddlewareErrorResponse(new Error('internal detail'), api),
    createValidationErrorResponse({ field: ['required'] }, api),
    createNotFoundResponse('/missing', api),
    createErrorResponse(new Error('internal detail'), browser),
    createNotFoundResponse('/missing', browser),
  ])
}

test('JSON and HTML error factories apply production security defaults', async () => {
  const responses = await errorResponses()
  expect(responses.map(response => response.status)).toEqual([500, 403, 500, 422, 404, 500, 404])
  for (const [index, response] of responses.entries()) {
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
    expect(response.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains')
    expect(response.headers.get('content-security-policy')).toBe("default-src 'self'")
    expect(response.headers.get('content-type')).toBe(index < 5 ? 'application/json' : 'text/html; charset=utf-8')
    const body = await response.text()
    if (response.status === 500)
      expect(body).not.toContain('internal detail')
  }
})

test('explicit per-error security headers and Retry-After survive normalization', async () => {
  const error = Object.assign(new Error('limited'), {
    status: 429,
    headers: { 'x-frame-options': 'DENY', 'Content-Security-Policy': "default-src 'none'", 'Retry-After': '12', 'content-type': 'text/plain' },
  })
  const response = await createMiddlewareErrorResponse(error, new Request('http://localhost/'))
  expect(response.status).toBe(429)
  expect(response.headers.get('x-frame-options')).toBe('DENY')
  expect(response.headers.get('content-security-policy')).toBe("default-src 'none'")
  expect(response.headers.get('retry-after')).toBe('12')
  expect(response.headers.get('content-type')).toBe('application/json')
  expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  expect((await response.json()).message).toBe('limited')
})

test('under a compliance profile JSON errors carry the strict API CSP and HTML errors none (stacksjs/stacks#3616)', async () => {
  const savedProfile = config.compliance.profile
  try {
    config.compliance.profile = 'hipaa'
    delete process.env.STACKS_CSP
    __resetSecurityHeadersCache()
    const responses = await errorResponses()
    for (const [index, response] of responses.entries()) {
      expect([index, response.headers.get('content-security-policy')]).toEqual([index, index < 5 ? "default-src 'none'; frame-ancestors 'none'" : null])
      await response.text()
    }
    // A policy the error names itself still wins.
    const named = await createMiddlewareErrorResponse(Object.assign(new Error('limited'), { status: 429, headers: { 'Content-Security-Policy': "default-src 'self'" } }), new Request('http://localhost/'))
    expect(named.headers.get('content-security-policy')).toBe("default-src 'self'")
  }
  finally {
    config.compliance.profile = savedProfile
  }
})

test('the security opt-out applies to error factories too', async () => {
  process.env.STACKS_SECURITY_HEADERS_DISABLE = 'true'
  __resetSecurityHeadersCache()
  for (const response of await errorResponses()) {
    for (const name of ['x-content-type-options', 'x-frame-options', 'referrer-policy', 'strict-transport-security', 'content-security-policy'])
      expect(response.headers.has(name)).toBe(false)
    await response.text()
  }
})

test('router 405 and unmatched 404 responses carry security headers across handleRequest and serve (stacksjs/stacks#3724)', async () => {
  const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
  router.post('/only-post', () => ({ ok: true }))

  const direct405 = await router.handleRequest(new Request('http://localhost/only-post'))
  expect(direct405.status).toBe(405)
  expect(direct405.headers.get('allow')).toBe('POST')
  expect(direct405.headers.get('x-content-type-options')).toBe('nosniff')
  expect(direct405.headers.get('x-frame-options')).toBe('SAMEORIGIN')
  expect(direct405.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
  expect(direct405.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains')
  expect(direct405.headers.get('content-security-policy')).toBe("default-src 'self'")

  const direct404 = await router.handleRequest(new Request('http://localhost/missing'))
  expect(direct404.status).toBe(404)
  expect(direct404.headers.get('x-content-type-options')).toBe('nosniff')
  expect(direct404.headers.get('x-frame-options')).toBe('SAMEORIGIN')
  expect(direct404.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
  expect(direct404.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains')
  expect(direct404.headers.get('content-security-policy')).toBe("default-src 'self'")

  for (const nativeRoutes of [false, true]) {
    const served = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    served.post('/only-post', () => ({ ok: true }))
    const server = await served.serve({ hostname: '127.0.0.1', port: 0, nativeRoutes })
    try {
      const res405 = await fetch(`http://127.0.0.1:${server.port}/only-post`)
      expect(res405.status).toBe(405)
      expect(res405.headers.get('allow')).toBe('POST')
      expect(res405.headers.get('x-content-type-options')).toBe('nosniff')
      expect(res405.headers.get('x-frame-options')).toBe('SAMEORIGIN')
      expect(res405.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
      expect(res405.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains')
      expect(res405.headers.get('content-security-policy')).toBe("default-src 'self'")
      await res405.text()

      const res404 = await fetch(`http://127.0.0.1:${server.port}/missing`)
      expect(res404.status).toBe(404)
      expect(res404.headers.get('x-content-type-options')).toBe('nosniff')
      expect(res404.headers.get('x-frame-options')).toBe('SAMEORIGIN')
      expect(res404.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
      await res404.text()
    }
    finally {
      server.stop(true)
    }
  }
})

test('router 405 respects global middleware header overrides, compliance API CSP, and opt-out (stacksjs/stacks#3724)', async () => {
  const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
  router.use(async (_req, next) => {
    const res = await next()
    res.headers.set('X-Frame-Options', 'DENY')
    return res
  })
  router.post('/only-post', () => ({ ok: true }))

  const savedProfile = config.compliance.profile
  try {
    config.compliance.profile = 'hipaa'
    delete process.env.STACKS_CSP
    __resetSecurityHeadersCache()

    const compliance405 = await router.handleRequest(new Request('http://localhost/only-post'))
    expect(compliance405.status).toBe(405)
    expect(compliance405.headers.get('x-frame-options')).toBe('DENY')
    expect(compliance405.headers.get('x-content-type-options')).toBe('nosniff')
    expect(compliance405.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
    expect(compliance405.headers.get('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'none'")
  }
  finally {
    config.compliance.profile = savedProfile
    __resetSecurityHeadersCache()
  }

  process.env.STACKS_SECURITY_HEADERS_DISABLE = 'true'
  __resetSecurityHeadersCache()
  const plainRouter = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
  plainRouter.post('/only-post', () => ({ ok: true }))
  const disabled405 = await plainRouter.handleRequest(new Request('http://localhost/only-post'))
  expect(disabled405.status).toBe(405)
  expect(disabled405.headers.has('x-content-type-options')).toBe(false)
  expect(disabled405.headers.has('x-frame-options')).toBe(false)
  expect(disabled405.headers.has('referrer-policy')).toBe(false)
})
