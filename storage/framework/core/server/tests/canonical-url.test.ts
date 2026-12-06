import { describe, expect, it } from 'bun:test'
import { canonicalPath, describeCanonicalUrlRules, hasCanonicalUrlRules, resolveCanonicalUrl, resolveCanonicalUrlRules } from '../src/canonical-url'

function get(url: string, host?: string, method = 'GET'): Request {
  const headers = new Headers()
  headers.set('host', host ?? new URL(url).host)
  return new Request(url, { method, headers })
}

describe('canonical URLs: one URL per page', () => {
  describe('resolveCanonicalUrlRules', () => {
    it('reads app.url as an origin, bare host or URL, and redirect hosts in any spelling', () => {
      const rules = resolveCanonicalUrlRules({ appUrl: 'example.com', redirectUrls: ['www.example.com', 'https://Example.net/', 'example.dev:8443'] })
      expect(rules.origin).toBe('https://example.com')
      expect([...rules.hosts]).toEqual(['www.example.com', 'example.net', 'example.dev'])
      expect(rules.trailingSlash).toBe('ignore')
    })

    it('takes a single string, and drops the canonical host itself so nothing loops', () => {
      expect([...resolveCanonicalUrlRules({ appUrl: 'https://example.com', redirectUrls: 'www.example.com' }).hosts]).toEqual(['www.example.com'])
      expect([...resolveCanonicalUrlRules({ appUrl: 'https://example.com', redirectUrls: ['example.com', 'EXAMPLE.com'] }).hosts]).toEqual([])
    })

    it('redirects no host without a usable app.url', () => {
      const rules = resolveCanonicalUrlRules({ appUrl: '', redirectUrls: ['www.example.com'] })
      expect(rules.origin).toBeNull()
      expect(rules.hosts.size).toBe(0)
      expect(hasCanonicalUrlRules(rules)).toBe(false)
    })

    it('treats an unknown trailing-slash policy as ignore', () => {
      expect(resolveCanonicalUrlRules({ trailingSlash: 'sometimes' as never }).trailingSlash).toBe('ignore')
    })
  })

  describe('canonicalPath', () => {
    it('strips trailing slashes under never, keeping the root', () => {
      expect(canonicalPath('/pricing/', 'never')).toBe('/pricing')
      expect(canonicalPath('/a/b///', 'never')).toBe('/a/b')
      expect(canonicalPath('/pricing', 'never')).toBeNull()
      expect(canonicalPath('/', 'never')).toBeNull()
    })

    it('adds one under always, except for a path ending in a file name', () => {
      expect(canonicalPath('/pricing', 'always')).toBe('/pricing/')
      expect(canonicalPath('/pricing/', 'always')).toBeNull()
      expect(canonicalPath('/blog/feed.xml', 'always')).toBeNull()
    })

    it('changes nothing under ignore', () => {
      expect(canonicalPath('/pricing/', 'ignore')).toBeNull()
      expect(canonicalPath('/pricing', 'ignore')).toBeNull()
    })
  })

  describe('resolveCanonicalUrl', () => {
    const rules = resolveCanonicalUrlRules({ appUrl: 'https://example.com', redirectUrls: ['www.example.com'], trailingSlash: 'never' })

    it('sends a redirect host to the same path and query on the app origin, permanently', () => {
      const res = resolveCanonicalUrl(get('https://www.example.com/pricing?plan=pro'), rules)!
      expect(res.status).toBe(301)
      expect(res.headers.get('location')).toBe('https://example.com/pricing?plan=pro')
    })

    it('fixes the host and the slash in one hop', () => {
      expect(resolveCanonicalUrl(get('https://www.example.com/pricing/?a=1'), rules)!.headers.get('location')).toBe('https://example.com/pricing?a=1')
      expect(resolveCanonicalUrl(get('https://www.example.com/'), rules)!.headers.get('location')).toBe('https://example.com/')
    })

    it('strips a trailing slash on the canonical host with a relative Location', () => {
      const res = resolveCanonicalUrl(get('https://example.com/blog/post/?utm_source=x'), rules)!
      expect(res.status).toBe(301)
      expect(res.headers.get('location')).toBe('/blog/post?utm_source=x')
    })

    it('leaves a canonical URL, another host, a POST and the API alone', () => {
      expect(resolveCanonicalUrl(get('https://example.com/pricing'), rules)).toBeUndefined()
      expect(resolveCanonicalUrl(get('https://example.com/'), rules)).toBeUndefined()
      expect(resolveCanonicalUrl(get('https://docs.example.com/pricing'), rules)).toBeUndefined()
      expect(resolveCanonicalUrl(get('https://www.example.com/pricing/', undefined, 'POST'), rules)).toBeUndefined()
      expect(resolveCanonicalUrl(get('https://www.example.com/api/users/'), rules)).toBeUndefined()
      expect(resolveCanonicalUrl(get('https://example.com/api'), rules)).toBeUndefined()
    })

    it('redirects HEAD like GET', () => {
      expect(resolveCanonicalUrl(get('https://www.example.com/x', undefined, 'HEAD'), rules)?.status).toBe(301)
    })

    it('reads the host from the Host header, ignoring its port and case', () => {
      expect(resolveCanonicalUrl(get('http://127.0.0.1:3000/x', 'WWW.Example.com:443'), rules)!.headers.get('location')).toBe('https://example.com/x')
      // Behind a front that rewrote Host, nothing fires: no redirect, no loop.
      expect(resolveCanonicalUrl(get('http://127.0.0.1:3000/x', '127.0.0.1:3000'), rules)).toBeUndefined()
    })

    it('never builds a protocol-relative Location from a doubled leading slash', () => {
      const res = resolveCanonicalUrl(get('https://example.com//evil.com/'), rules)!
      expect(res.headers.get('location')).toBe('/evil.com')
    })

    it('does nothing with the defaults', () => {
      const none = resolveCanonicalUrlRules({ appUrl: 'https://example.com' })
      expect(hasCanonicalUrlRules(none)).toBe(false)
      expect(resolveCanonicalUrl(get('https://example.com/pricing/'), none)).toBeUndefined()
      expect(resolveCanonicalUrl(get('https://example.com/pricing/'), undefined)).toBeUndefined()
    })

    it('says what it will do at boot', () => {
      expect(describeCanonicalUrlRules(rules)).toBe('www.example.com → https://example.com; trailing slash: never')
      expect(describeCanonicalUrlRules(resolveCanonicalUrlRules({}))).toBe('')
    })
  })
})
