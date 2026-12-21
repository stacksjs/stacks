import { describe, expect, it } from 'bun:test'
import { proxyErrorResponse } from '../src/proxy'

describe('proxyErrorResponse negotiation and security headers', () => {
  it('returns standard JSON envelope for API callers with Cache-Control and security headers', async () => {
    const res = proxyErrorResponse(
      new Request('http://localhost/api/orders', { headers: { Accept: 'application/json' } }),
      502,
      'Upstream backend is unavailable.',
    )

    expect(res.status).toBe(502)
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    const body = await res.json()
    expect(body.error).toBe('Bad Gateway')
    expect(body.message).toBe('Upstream backend is unavailable.')
    expect(body.status).toBe(502)
    expect(typeof body.timestamp).toBe('string')
  })

  it('returns RFC 9457 application/problem+json when explicitly accepted', async () => {
    const res = proxyErrorResponse(
      new Request('http://localhost/api/orders', { headers: { Accept: 'application/problem+json' } }),
      504,
      'Upstream backend timed out after 30000ms',
    )

    expect(res.status).toBe(504)
    expect(res.headers.get('content-type')).toContain('application/problem+json')
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = await res.json()
    expect(body.title).toBe('Gateway Timeout')
    expect(body.status).toBe(504)
    expect(body.instance).toBe('/api/orders')
  })

  it('returns self-contained HTML for browser document requests', async () => {
    const res = proxyErrorResponse(
      new Request('http://localhost/checkout', { headers: { Accept: 'text/html' } }),
      502,
      'Upstream backend is unavailable.',
    )

    expect(res.status).toBe(502)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(res.headers.get('cache-control')).toBe('no-store')
    const html = await res.text()
    expect(html).toContain('502 Bad Gateway')
    expect(html).toContain('Upstream backend is unavailable.')
  })
})
