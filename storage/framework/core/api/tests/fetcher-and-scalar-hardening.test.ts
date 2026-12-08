import { afterEach, describe, expect, it } from 'bun:test'
import { Http } from '@stacksjs/http'
import { fetcher } from '../src/fetcher'
import { renderScalarDocsHtml } from '../src/scalar-docs'

afterEach(() => {
  Http.clearFake()
})

describe('api Fetcher and Scalar docs hardening', () => {
  it('recognizes all 5xx status codes in serverError() and gracefully handles malformed JSON', async () => {
    Http.fake({
      'https://api.example.test/502': () => Http.response('<html>Bad Gateway</html>', 502, { 'content-type': 'application/json' }),
      'https://api.example.test/503': () => Http.response({ error: 'down' }, 503, { 'content-type': 'application/json' }),
    })

    const r502 = await fetcher.get('https://api.example.test/502')
    expect(r502.status).toBe(502)
    expect(r502.serverError()).toBe(true)
    expect(r502.data).toBe('<html>Bad Gateway</html>')

    const r503 = await fetcher.get('https://api.example.test/503')
    expect(r503.status).toBe(503)
    expect(r503.serverError()).toBe(true)
    expect(r503.data).toEqual({ error: 'down' })
  })

  it('emits type="application/json" on the inline Scalar api-reference script tag', () => {
    const html = renderScalarDocsHtml({
      title: 'Test API',
      spec: { openapi: '3.1.0', info: { title: 'Test', version: '1.0.0' }, paths: {} },
    })
    expect(html).toContain('id="api-reference"')
    expect(html).toContain('type="application/json"')
  })
})
