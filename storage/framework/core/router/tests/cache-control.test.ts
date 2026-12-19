/**
 * stacksjs/stacks#3566: cache headers for dynamic routes - `.cache()` on a
 * route, `response.cache()` in an action, conditional requests, and the rule
 * that a cookie-setting or authorized response is never shared.
 */

import { describe, expect, it } from 'bun:test'
import { createStacksRouter } from '../src/stacks-router'
import { cacheControlValue, ifNoneMatchMatches, normalizeCacheQuery } from '../src/cache-control'
import { response } from '../src/index'

function get(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${path}`, { headers: { accept: 'application/json', ...headers } })
}

describe('route.cache()', () => {
  it('emits Cache-Control, CDN-Cache-Control, Vary, Cache-Tag and an ETag', async () => {
    const stacks = createStacksRouter()
    stacks.get('/v1/suggest', () => ({ results: ['Berlin'] })).cache({ sMaxAge: 300, staleWhileRevalidate: 60, vary: ['Accept-Language'], tags: ['suggest', 'de'], cloudflare: true })
    const res = await stacks.bunRouter.handleRequest(get('/v1/suggest?q=ber'))

    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('public, s-maxage=300, stale-while-revalidate=60')
    expect(res.headers.get('cdn-cache-control')).toBe('public, max-age=300, stale-while-revalidate=60')
    expect(res.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=300, stale-while-revalidate=60')
    expect(res.headers.get('vary')).toContain('Accept-Language')
    expect(res.headers.get('cache-tag')).toBe('suggest,de')
    expect(res.headers.get('etag')).toMatch(/^W\/"/)
    expect(await res.json()).toEqual({ results: ['Berlin'] })
  })

  it('answers a matching If-None-Match with a bodiless 304', async () => {
    const stacks = createStacksRouter()
    stacks.get('/v1/suggest', () => ({ results: ['Berlin'] })).cache({ sMaxAge: 300 })
    const first = await stacks.bunRouter.handleRequest(get('/v1/suggest'))
    const etag = first.headers.get('etag')!

    const again = await stacks.bunRouter.handleRequest(get('/v1/suggest', { 'if-none-match': etag }))
    expect(again.status).toBe(304)
    expect(await again.text()).toBe('')
    expect(again.headers.get('etag')).toBe(etag)
    expect(again.headers.get('cache-control')).toBe('public, s-maxage=300')

    const changed = await stacks.bunRouter.handleRequest(get('/v1/suggest', { 'if-none-match': 'W/"other"' }))
    expect(changed.status).toBe(200)
  })

  it('keeps a response that sets a cookie private, unless the policy allows it', async () => {
    const stacks = createStacksRouter()
    const withCookie = () => new Response('{}', { headers: { 'content-type': 'application/json', 'set-cookie': 'session=abc; Path=/' } })
    stacks.get('/private', withCookie).cache({ sMaxAge: 300, tags: ['x'] })
    stacks.get('/shared', withCookie).cache({ sMaxAge: 300, allowCookies: true })

    const kept = await stacks.bunRouter.handleRequest(get('/private'))
    expect(kept.headers.get('cache-control')).toBe('private')
    expect(kept.headers.get('cdn-cache-control')).toBeNull()
    expect(kept.headers.get('cache-tag')).toBeNull()

    const shared = await stacks.bunRouter.handleRequest(get('/shared'))
    expect(shared.headers.get('cache-control')).toBe('public, s-maxage=300')
  })

  it('keeps a response to an Authorization request private, unless the policy allows it', async () => {
    const stacks = createStacksRouter()
    stacks.get('/me', () => ({ ok: true })).cache({ sMaxAge: 300 })
    const res = await stacks.bunRouter.handleRequest(get('/me', { authorization: 'Bearer token' }))
    expect(res.headers.get('cache-control')).toBe('private')
    expect(res.headers.get('vary')).toContain('Authorization')
  })

  it('leaves errors and writes alone', async () => {
    const stacks = createStacksRouter()
    stacks.get('/missing', () => new Response('no', { status: 404 })).cache({ sMaxAge: 300 })
    const res = await stacks.bunRouter.handleRequest(get('/missing'))
    expect(res.status).toBe(404)
    expect(res.headers.get('cdn-cache-control')).toBeNull()
  })

  it('redirects a non-canonical query to its canonical form', async () => {
    const stacks = createStacksRouter()
    stacks.get('/v1/suggest', () => ({ ok: true })).cache({ sMaxAge: 60, canonicalQuery: { params: ['q', 'lang'], lowercaseNames: true } })

    const res = await stacks.bunRouter.handleRequest(get('/v1/suggest?utm_source=x&Lang=de&q=ber'))
    expect(res.status).toBe(308)
    expect(res.headers.get('location')).toBe('/v1/suggest?lang=de&q=ber')

    const canonical = await stacks.bunRouter.handleRequest(get('/v1/suggest?lang=de&q=ber'))
    expect(canonical.status).toBe(200)
  })

  it('refuses a policy with a bad number where the route is declared', () => {
    const stacks = createStacksRouter()
    expect(() => stacks.get('/x', () => ({})).cache({ sMaxAge: -1 })).toThrow(RangeError)
  })
})

describe('response.cache()', () => {
  it('lets an action choose the policy per request', async () => {
    const stacks = createStacksRouter()
    stacks.get('/v1/suggest', (req: any) => {
      const q = new URL(req.url).searchParams.get('q') ?? ''
      return response.cache({ sMaxAge: q.length > 3 ? 300 : 30 }, { q })
    })

    const short = await stacks.bunRouter.handleRequest(get('/v1/suggest?q=be'))
    expect(short.headers.get('cache-control')).toBe('public, s-maxage=30')
    expect(await short.json()).toEqual({ q: 'be' })
    const long = await stacks.bunRouter.handleRequest(get('/v1/suggest?q=berlin'))
    expect(long.headers.get('cache-control')).toBe('public, s-maxage=300')
  })
})

describe('the helpers', () => {
  it('render Cache-Control', () => {
    expect(cacheControlValue({ maxAge: 0, sMaxAge: 300 })).toBe('public, max-age=0, s-maxage=300')
    expect(cacheControlValue({ private: true, maxAge: 60 })).toBe('private, max-age=60')
    expect(cacheControlValue({ noStore: true, sMaxAge: 60 })).toBe('no-store')
    expect(cacheControlValue({ public: true, maxAge: 31536000, immutable: true })).toBe('public, max-age=31536000, immutable')
  })

  it('normalize a query: sorted, selected, names lower-cased', () => {
    expect(normalizeCacheQuery('http://x/a?b=2&a=1')).toBe('/a?a=1&b=2')
    expect(normalizeCacheQuery('http://x/a?B=2&a=1&utm=z', { params: ['a', 'b'], lowercaseNames: true })).toBe('/a?a=1&b=2')
    expect(normalizeCacheQuery('http://x/a')).toBe('/a')
  })

  it('compare If-None-Match weakly', () => {
    expect(ifNoneMatchMatches('W/"abc"', '"abc"')).toBe(true)
    expect(ifNoneMatchMatches('"x", W/"abc"', 'W/"abc"')).toBe(true)
    expect(ifNoneMatchMatches('*', 'W/"abc"')).toBe(true)
    expect(ifNoneMatchMatches('"x"', 'W/"abc"')).toBe(false)
  })
})

it('keeps handler failures intact under conditional cache.headers requests', async () => {
  const router = createStacksRouter({ csrf: false, autoDiscoverRoutes: false })
  router.get('/unavailable', () => new Response('retry later', {
    status: 503,
    headers: { ETag: '"v1"' },
  })).middleware('cache.headers:public;max_age=60')
  for (const [key, value] of Object.entries({ 'If-None-Match': '"v1"', 'If-Match': '"old"' })) {
    const headers = { [key]: value }
    const res = await router.handleRequest(get('/unavailable', headers))
    expect(res.status).toBe(503)
    expect(await res.text()).toBe('retry later')
    expect(res.headers.get('cache-control') ?? '').not.toContain('public')
  }
})
