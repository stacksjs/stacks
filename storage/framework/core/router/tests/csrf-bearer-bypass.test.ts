import { describe, expect, test } from 'bun:test'
import type { EnhancedRequest } from '@stacksjs/bun-router'
import { Csrf } from '@stacksjs/bun-router'

function makeRequest(
  method: string,
  headers: Record<string, string> = {},
  body?: string,
): EnhancedRequest {
  return new Request('http://localhost/api/orders', {
    method,
    headers,
    body,
  }) as EnhancedRequest
}

describe('CSRF middleware - bearer-token bypass (stacksjs/stacks#1922)', () => {
  test('the default policy requires CSRF even with a bearer header', async () => {
    const csrf = new Csrf()
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      const req = makeRequest(method, { Authorization: 'Bearer pat_test_abc123' })
      const response = await csrf.handle(req, async () => new Response('ok'))
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ error: 'CSRF token validation failed' })
    }
  })

  // Only routes that independently authenticate bearer tokens can opt in.
  test('POST with valid Bearer token but no CSRF token → passes through', async () => {
    const csrf = new Csrf({ skipBearerAuth: true })
    const req = makeRequest('POST', {
      'Authorization': 'Bearer pat_test_abc123',
      'Content-Type': 'application/json',
    }, JSON.stringify({ items: [] }))

    const next = async () => new Response('ok', { status: 200 })
    const response = await csrf.handle(req, next)

    expect(response.status).toBe(200)
    expect(await response.text()).toBe('ok')
  })

  test('PATCH with Bearer token (lowercase header) → passes through', async () => {
    // Headers are case-insensitive — middleware must check both casings.
    const csrf = new Csrf({ skipBearerAuth: true })
    const req = makeRequest('PATCH', {
      'authorization': 'Bearer pat_test_abc123',
    })

    const next = async () => new Response('ok', { status: 200 })
    const response = await csrf.handle(req, next)
    expect(response.status).toBe(200)
  })

  test('DELETE with Bearer token → passes through', async () => {
    const csrf = new Csrf({ skipBearerAuth: true })
    const req = makeRequest('DELETE', {
      'Authorization': 'Bearer pat_test_abc123',
    })

    const next = async () => new Response(null, { status: 204 })
    const response = await csrf.handle(req, next)
    expect(response.status).toBe(204)
  })

  test('Bearer token still wins when an invalid CSRF header is also present', async () => {
    const csrf = new Csrf({ skipBearerAuth: true })
    const req = makeRequest('POST', {
      'Authorization': 'Bearer pat_test_abc123',
      'X-CSRF-Token': 'stale-browser-token',
    })

    const next = async () => new Response('ok', { status: 200 })
    const response = await csrf.handle(req, next)
    expect(response.status).toBe(200)
  })

  test('POST with Authorization: Basic ... → does NOT bypass (basic auth is cookie-adjacent)', async () => {
    const csrf = new Csrf({ skipBearerAuth: true })
    const req = makeRequest('POST', {
      'Authorization': 'Basic dXNlcjpwYXNz',
      'Content-Type': 'application/json',
    })

    const next = async () => new Response('ok', { status: 200 })
    const response = await csrf.handle(req, next)
    // No bearer, no CSRF token, no cookie → 403.
    expect(response.status).toBe(403)
    const body = await response.json() as { error: string }
    expect(body.error).toBe('CSRF token validation failed')
  })

  test('POST with no Authorization header → CSRF still enforced (regression guard)', async () => {
    const csrf = new Csrf({ skipBearerAuth: true })
    const req = makeRequest('POST', {
      'Content-Type': 'application/json',
    })

    const next = async () => new Response('ok', { status: 200 })
    const response = await csrf.handle(req, next)
    expect(response.status).toBe(403)
  })

  test('POST with malformed Authorization: Bearer (no token) → does NOT bypass', async () => {
    // A header that's literally `Bearer ` with no token must not
    // bypass — that's a malformed request, not a legit auth attempt.
    const csrf = new Csrf({ skipBearerAuth: true })
    const req = makeRequest('POST', {
      'Authorization': 'Bearer ',
    })

    const next = async () => new Response('ok', { status: 200 })
    const response = await csrf.handle(req, next)
    expect(response.status).toBe(403)
  })

  test('GET with Bearer token → already exempt (safe method, no regression)', async () => {
    // Safe methods were always exempt — this test just pins that the
    // bearer branch doesn't interfere with the existing safe-method path.
    const csrf = new Csrf()
    const req = makeRequest('GET', {
      'Authorization': 'Bearer pat_test_abc123',
    })

    const next = async () => new Response('ok', { status: 200 })
    const response = await csrf.handle(req, next)
    expect(response.status).toBe(200)
  })
})
