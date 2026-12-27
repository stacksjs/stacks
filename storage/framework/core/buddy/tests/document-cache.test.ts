import { describe, expect, it } from 'bun:test'
import { applyDocumentCacheControl, buildDocumentCacheControl, carriesVisitorState, isAuthenticatedRequest, isSpaFragmentExchange } from '../src/production-server'

function anon(headers: Record<string, string> = {}): Request {
  return new Request('https://example.com/privacy', { headers })
}

function html(init?: ResponseInit): Response {
  return new Response('<!doctype html><title>x</title>', {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    ...init,
  })
}

describe('buildDocumentCacheControl', () => {
  it('builds a shared-cache header from the declared seconds', () => {
    expect(buildDocumentCacheControl({ maxAge: 60, staleWhileRevalidate: 600 }))
      .toBe('public, max-age=60, stale-while-revalidate=600')
  })

  it('omits stale-while-revalidate when it was not asked for', () => {
    expect(buildDocumentCacheControl({ maxAge: 30 })).toBe('public, max-age=30')
  })

  it('declares nothing for an absent, zero or nonsense max-age', () => {
    expect(buildDocumentCacheControl()).toBeUndefined()
    expect(buildDocumentCacheControl({})).toBeUndefined()
    expect(buildDocumentCacheControl({ maxAge: 0 })).toBeUndefined()
    expect(buildDocumentCacheControl({ maxAge: -5 })).toBeUndefined()
    expect(buildDocumentCacheControl({ maxAge: Number.NaN })).toBeUndefined()
  })
})

describe('applyDocumentCacheControl', () => {
  const header = 'public, max-age=60'

  it('marks a plain HTML document cacheable', () => {
    expect(applyDocumentCacheControl(anon(), html(), header).headers.get('cache-control')).toBe(header)
  })

  it('keeps a nonce-bearing page out of the shared cache in both CSP modes', () => {
    for (const policy of ['content-security-policy', 'content-security-policy-report-only']) {
      const response = html()
      response.headers.set(policy, "script-src 'self' 'nonce-fixture'")
      response.headers.set('cache-control', 'private, no-store')
      expect(applyDocumentCacheControl(anon(), response, header).headers.get('cache-control')).toBe('private, no-store')
    }
  })

  it('keeps shared caching available for pages with a static CSP', () => {
    const response = html()
    response.headers.set('content-security-policy', "script-src 'self'")
    expect(applyDocumentCacheControl(anon(), response, header).headers.get('cache-control')).toBe(header)
  })

  it('REFUSES a document that sets a cookie', () => {
    // The safety of the whole feature. A response with Set-Cookie is about one
    // visitor; a shared cache told to reuse it serves their page, session
    // cookie and all, to whoever asks next.
    const response = html()
    response.headers.append('set-cookie', 'session=abc; Path=/; HttpOnly')

    expect(applyDocumentCacheControl(anon(), response, header).headers.get('cache-control')).toBeNull()
    expect(applyDocumentCacheControl(anon(), response, header).headers.getSetCookie()).toHaveLength(1)
  })

  it('REPLACES the pipeline default, which is the whole point', () => {
    // stx marks every page render `no-store`. A version that only filled in a
    // missing header could never fire, so declaring `documents` did nothing at
    // all — the defect this replaced.
    const response = html({ headers: { 'content-type': 'text/html', 'cache-control': 'no-store' } })
    expect(applyDocumentCacheControl(anon(), response, header).headers.get('cache-control')).toBe(header)
  })

  it('REFUSES an authenticated request even when the response sets nothing', () => {
    const signedIn = anon({ cookie: 'session_id=abc; X-CSRF-Token=t' })
    expect(applyDocumentCacheControl(signedIn, html(), header).headers.get('cache-control')).toBeNull()

    const bearer = anon({ authorization: 'Bearer abc' })
    expect(applyDocumentCacheControl(bearer, html(), header).headers.get('cache-control')).toBeNull()
  })

  it('only touches successful HTML', () => {
    const notFound = new Response('nope', { status: 404, headers: { 'content-type': 'text/html' } })
    expect(applyDocumentCacheControl(anon(), notFound, header).headers.get('cache-control')).toBeNull()

    const json = new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    expect(applyDocumentCacheControl(anon(), json, header).headers.get('cache-control')).toBeNull()
  })

  it('is a no-op when nothing was declared, so the default costs nothing', () => {
    const response = html()
    expect(applyDocumentCacheControl(anon(), response, undefined)).toBe(response)
  })

  it('keeps the body intact', async () => {
    const out = applyDocumentCacheControl(anon(), html(), header)
    expect(await out.text()).toContain('<!doctype html>')
  })

  it('lets seedCsrfCookieIfMissing skip Set-Cookie when document caching marks the page shared', async () => {
    const { seedCsrfCookieIfMissing } = await import('../../router/src/csrf')
    const shared = applyDocumentCacheControl(anon(), html(), header)
    const afterCsrf = seedCsrfCookieIfMissing(anon(), shared)
    expect(afterCsrf.headers.get('cache-control')).toBe(header)
    expect(afterCsrf.headers.getSetCookie()).toEqual([])

    // A non-shareable response (authenticated request) still gets its CSRF cookie.
    const signedIn = anon({ authorization: 'Bearer abc' })
    const unshared = applyDocumentCacheControl(signedIn, html(), header)
    const afterSignedInCsrf = seedCsrfCookieIfMissing(signedIn, unshared)
    expect(afterSignedInCsrf.headers.get('cache-control')).toBeNull()
    expect(afterSignedInCsrf.headers.getSetCookie()[0]).toStartWith('X-CSRF-Token=')
  })
})

describe('isAuthenticatedRequest', () => {
  const req = (headers: Record<string, string>) => new Request('https://example.com/', { headers })

  it('does not count the CSRF cookie as a session', () => {
    // Every visitor gets one, signed in or not. Counting it would make every
    // page uncacheable for everybody.
    expect(isAuthenticatedRequest(req({ cookie: 'X-CSRF-Token=abc123' }))).toBe(false)
  })

  it('counts a bearer token', () => {
    expect(isAuthenticatedRequest(req({ authorization: 'Bearer abc' }))).toBe(true)
  })

  it('counts session-shaped cookies', () => {
    expect(isAuthenticatedRequest(req({ cookie: 'session_id=x' }))).toBe(true)
    expect(isAuthenticatedRequest(req({ cookie: 'auth_token=x' }))).toBe(true)
    expect(isAuthenticatedRequest(req({ cookie: 'remember_me=x' }))).toBe(true)
  })

  it('finds one among several', () => {
    expect(isAuthenticatedRequest(req({ cookie: 'theme=dark; X-CSRF-Token=t; auth_token=x' }))).toBe(true)
  })

  it('ignores cookies that are nobody\'s session', () => {
    expect(isAuthenticatedRequest(req({ cookie: 'theme=dark; locale=en' }))).toBe(false)
    expect(isAuthenticatedRequest(req({}))).toBe(false)
  })
})

describe('SPA router fragments', () => {
  const header = 'public, max-age=60, stale-while-revalidate=86400'

  function fragment(): Response {
    return new Response('<div class="page">x</div>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'x-stx-fragment': 'true', 'cache-control': 'private, no-store' },
    })
  }

  function routerRequest(): Request {
    return new Request('https://example.com/about', { headers: { 'x-stx-router': 'true' } })
  }

  // The bug this guards: a fragment is 200, text/html, sets no cookie and
  // belongs to nobody, so it passed every other check and was handed the
  // shared-cache header meant for pages. The router then compared the build id
  // on a cached fragment against its own fresh document, disagreed, and did a
  // full page load on every navigation after a deploy.
  it('REFUSES a response that declares itself a fragment', () => {
    const applied = applyDocumentCacheControl(anon(), fragment(), header)
    expect(applied.headers.get('cache-control')).toBe('private, no-store')
  })

  it('REFUSES when the request asked for a fragment, whatever came back', () => {
    const applied = applyDocumentCacheControl(routerRequest(), html(), header)
    expect(applied.headers.get('cache-control')).toBeNull()
  })

  it('still marks the document representation of that same url cacheable', () => {
    // The point of Vary: one url, two representations, and only one of them
    // is a page. Fixing the fragment must not cost the document its caching.
    const applied = applyDocumentCacheControl(anon(), html(), header)
    expect(applied.headers.get('cache-control')).toBe(header)
  })

  it('leaves the fragment body and its other headers intact', () => {
    const applied = applyDocumentCacheControl(routerRequest(), fragment(), header)
    expect(applied.headers.get('x-stx-fragment')).toBe('true')
  })
})

describe('isSpaFragmentExchange', () => {
  const plainReq = new Request('https://example.com/about')
  const plainRes = new Response('', { headers: { 'content-type': 'text/html' } })

  it('is true when the response declares itself a fragment', () => {
    expect(isSpaFragmentExchange(plainReq, new Response('', { headers: { 'x-stx-fragment': 'true' } }))).toBe(true)
  })

  it('is true when the request asked for one', () => {
    expect(isSpaFragmentExchange(new Request('https://example.com/about', { headers: { 'x-stx-router': 'true' } }), plainRes)).toBe(true)
  })

  it('is false for an ordinary page load', () => {
    expect(isSpaFragmentExchange(plainReq, plainRes)).toBe(false)
  })

  // "no information" is not "fragment": a header that is present but not the
  // literal 'true' the router sends must not switch behaviour on.
  it('is false for a header that is present but not the router\'s value', () => {
    expect(isSpaFragmentExchange(new Request('https://example.com/a', { headers: { 'x-stx-router': 'false' } }), plainRes)).toBe(false)
  })
})

describe('carriesVisitorState', () => {
  const req = (headers: Record<string, string>) => new Request('https://example.com/', { headers })

  it('lets a first visit and a returning anonymous visitor share a render', () => {
    expect(carriesVisitorState(req({}))).toBe(false)
    // Every visitor has this from their first page on, and no page renders it.
    expect(carriesVisitorState(req({ cookie: 'X-CSRF-Token=abc123' }))).toBe(false)
  })

  it('keeps a signed-in visitor out of the shared render cache', () => {
    expect(carriesVisitorState(req({ authorization: 'Bearer abc' }))).toBe(true)
    expect(carriesVisitorState(req({ cookie: 'X-CSRF-Token=t; auth_token=x' }))).toBe(true)
  })

  it('counts any other cookie, since a page can render from one that is not a session', () => {
    // A refused form's messages, the coming-soon bypass, an app's own cookie:
    // none of them look like a session, and each can change the page.
    expect(carriesVisitorState(req({ cookie: 'form_flash=eyJ' }))).toBe(true)
    expect(carriesVisitorState(req({ cookie: 'X-CSRF-Token=t; preview=1' }))).toBe(true)
  })
})
