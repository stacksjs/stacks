import { describe, expect, it } from 'bun:test'
import { createApiDocsResponse, DEFAULT_SCALAR_CDN_URL, renderScalarDocsHtml } from '../src/scalar-docs'

describe('@stacksjs/api Scalar Docs & OpenAPI edge cases', () => {
  it('neutralizes XSS payloads in title, theme, specUrl, cdnUrl, favicon, and inline spec', () => {
    const html = renderScalarDocsHtml({
      title: '</title><script>alert(1)</script>&"\'',
      theme: 'default" onload="alert(2)',
      specUrl: 'javascript:alert(3)',
      cdnUrl: 'data:text/javascript,alert(4)',
      favicon: 'vbscript:msgbox(5)',
      spec: {
        openapi: '3.1.0',
        info: {
          title: '</script><script>alert(6)</script>\u2028\u2029&<>',
          version: '1.0.0',
        },
        paths: {},
      },
    })

    // HTML tags and attribute breakouts are escaped
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;&amp;&quot;&#39;')
    expect(html).not.toContain('onload="alert(2)"')

    // Unsafe URL schemes fall back to safe default
    expect(html).not.toContain('javascript:alert(3)')
    expect(html).not.toContain('data:text/javascript,alert(4)')
    expect(html).not.toContain('vbscript:msgbox(5)')
    expect(html).toContain('/__openapi.json')

    // Inline JSON script neutralizes closing script tags and JS line separators
    expect(html).not.toContain('</script><script>alert(6)')
    expect(html).toContain('\\u003c/script\\u003e\\u003cscript\\u003ealert(6)')
    expect(html).toContain('\\u2028')
    expect(html).toContain('\\u2029')
    expect(html).toContain('\\u0026')
  })

  it('handles blank or whitespace-only URLs and light mode options cleanly', () => {
    const html = renderScalarDocsHtml({
      specUrl: '   ',
      cdnUrl: '',
      darkMode: false,
      hideModels: true,
      showSidebar: false,
    })

    expect(html).toContain('data-dark-mode="false"')
    expect(html).toContain('data-url="/__openapi.json"')
    expect(html).toContain('&quot;hideModels&quot;:true')
    expect(html).toContain('&quot;showSidebar&quot;:false')
    expect(html).not.toContain('<link rel="icon"')
    expect(html).not.toContain('id="stacks-openapi-inline"')
  })

  it('defaults CDN URL and returns proper HTTP response headers in createApiDocsResponse', async () => {
    const res = createApiDocsResponse({ title: 'My Service API', specUrl: '/api/openapi.json' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe('no-cache')

    const body = await res.text()
    expect(body).toContain(DEFAULT_SCALAR_CDN_URL)
    expect(body).toContain('My Service API')
    expect(body).toContain('/api/openapi.json')
  })
})
