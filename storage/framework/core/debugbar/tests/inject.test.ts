import { describe, expect, it } from 'bun:test'
import { debugbarScriptTag, injectDebugbar, isInjectableDocument, withHeader } from '../src/inject'

const options = { id: '0abc0000000000000000000', token: 'tok', version: 'v1', client: { shortcut: 'alt+shift+d' } }

function html(body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', ...headers } })
}

describe('injecting the bar', () => {
  it('appends one script before </body> of a full document', async () => {
    const response = injectDebugbar(html('<!doctype html><html><head><title>t</title></head><body><main>page</main></body></html>', { 'content-length': '80' }), options)
    const text = await response!.text()
    expect(text).toContain('<main>page</main><script src="/__debugbar/assets/debugbar.js?v=v1"')
    expect(text).toMatch(/<\/script><\/body><\/html>$/)
    expect(text.match(/data-stacks-debugbar/g)).toHaveLength(1)
    expect(text).toContain('data-id="0abc0000000000000000000"')
    expect(text).toContain('data-token="tok"')
    // The body grew, so the old length would truncate it.
    expect(response!.headers.has('content-length')).toBe(false)
  })

  it('leaves a router fragment alone', () => {
    const fragment = html('<main>next page</main>', { 'x-stx-fragment': 'true' })
    expect(isInjectableDocument(fragment)).toBe(false)
    expect(injectDebugbar(fragment, options)).toBeUndefined()
  })

  it('leaves anything that is not HTML alone', () => {
    for (const type of ['application/json', 'text/plain', 'text/css', 'image/png']) {
      const response = new Response('{}', { headers: { 'content-type': type } })
      expect(injectDebugbar(response, options)).toBeUndefined()
    }
    expect(injectDebugbar(new Response('<html><body></body></html>'), options)).toBeUndefined()
  })

  it('leaves a compressed body alone', () => {
    for (const encoding of ['gzip', 'br', 'zstd'])
      expect(injectDebugbar(html('<html><body></body></html>', { 'content-encoding': encoding }), options)).toBeUndefined()
  })

  it('leaves an empty or bodiless response alone', () => {
    expect(injectDebugbar(new Response(null, { status: 304, headers: { 'content-type': 'text/html' } }), options)).toBeUndefined()
    expect(injectDebugbar(new Response(null, { status: 204, headers: { 'content-type': 'text/html' } }), options)).toBeUndefined()
  })

  it('adds nothing to HTML that has no body element', async () => {
    const response = injectDebugbar(html('<div>a partial</div>'), options)
    expect(await response!.text()).toBe('<div>a partial</div>')
  })

  it('keeps status and other headers', () => {
    const response = injectDebugbar(new Response('<html><body></body></html>', { status: 404, headers: { 'content-type': 'text/html', 'x-custom': 'kept' } }), options)
    expect(response!.status).toBe(404)
    expect(response!.headers.get('x-custom')).toBe('kept')
  })

  it('escapes what it writes into attributes', () => {
    const tag = debugbarScriptTag({ id: 'a"><script>alert(1)</script>', token: 't"', version: 'v"', client: { note: '"><img>' } })
    expect(tag).not.toContain('<script>alert')
    expect(tag).not.toContain('<img>')
    expect(tag.match(/<script/g)).toHaveLength(1)
  })
})

describe('withHeader', () => {
  it('sets a header in place when it can', () => {
    const response = new Response('x')
    expect(withHeader(response, 'X-Debugbar-Id', 'abc')).toBe(response)
    expect(response.headers.get('x-debugbar-id')).toBe('abc')
  })

  it('copies a response whose headers are immutable', async () => {
    const frozen = Response.redirect('http://localhost/next', 302)
    const copy = withHeader(frozen, 'X-Debugbar-Id', 'abc')
    expect(copy.headers.get('x-debugbar-id')).toBe('abc')
    expect(copy.status).toBe(302)
    expect(copy.headers.get('location')).toBe('http://localhost/next')
  })
})
