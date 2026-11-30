import { describe, expect, test } from 'bun:test'
import { fetcher } from '../src'
import { withQuery } from '../src/query'

describe('@stacksjs/api fetcher & query edge cases', () => {
  test('fetcher builder methods are immutable and do not leak auth tokens or headers across derived clients', async () => {
    const authedA = fetcher.withToken('secret-token-A').withHeaders({ 'X-Tenant': 'alpha' })
    const authedB = fetcher.withBasicAuth('user', 'pass:word').withHeaders({ 'X-Tenant': 'beta' })

    const originalFetch = globalThis.fetch
    const seenHeaders: Headers[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqHeaders = input instanceof Request ? input.headers : new Headers(init?.headers)
      seenHeaders.push(new Headers(reqHeaders))
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    try {
      await fetcher.get('https://api.example.com/health')
      await authedA.get('https://api.example.com/a')
      await authedB.get('https://api.example.com/b')

      expect(seenHeaders[0]?.get('authorization')).toBeNull()
      expect(seenHeaders[0]?.get('x-tenant')).toBeNull()
      expect(seenHeaders[1]?.get('authorization')).toBe('Bearer secret-token-A')
      expect(seenHeaders[1]?.get('x-tenant')).toBe('alpha')
      expect(seenHeaders[2]?.get('authorization')).toBe(`Basic ${Buffer.from('user:pass:word').toString('base64')}`)
      expect(seenHeaders[2]?.get('x-tenant')).toBe('beta')
    }
    finally {
      globalThis.fetch = originalFetch
    }
  })

  test('withQuery preserves existing params, keeps fragments intact, encodes reserved characters, and skips nullish values', () => {
    const url = withQuery('/search?page=2#results', {
      q: 'a&b=c#hash',
      tag: 'ts',
      empty: null,
      missing: undefined,
    })
    expect(url).toStartWith('/search?')
    expect(url).toEndWith('#results')
    expect(url).toContain('page=2')
    expect(url).toContain('q=a%26b%3Dc%23hash')
    expect(url).toContain('tag=ts')
    expect(url).not.toContain('empty=')
    expect(url).not.toContain('missing=')

    const replaced = withQuery('/search?page=1#top', { page: 5 }, true)
    expect(replaced).toBe('/search?page=5#top')
  })
})
