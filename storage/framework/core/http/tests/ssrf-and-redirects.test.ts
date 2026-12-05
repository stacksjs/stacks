import { afterEach, describe, expect, test } from 'bun:test'
import { Http } from '../src/index'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  Http.restore()
})

describe('Http SSRF protection (.publicOnly / .preventPrivateNetworks)', () => {
  test('blocks cloud metadata, loopback, RFC 1918, IPv6 ULA/loopback, and local hostnames', async () => {
    const blockedUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'https://169.254.169.254/latest/meta-data/',
      'https://127.0.0.1/admin',
      'https://10.0.0.5/internal',
      'https://172.16.0.1/secret',
      'https://192.168.1.1/router',
      'https://[::1]/local',
      'https://[fc00::1]/ula',
      'https://localhost/db',
      'https://db.internal/query',
    ]

    for (const url of blockedUrls) {
      await expect(
        Http.publicOnly({ allowHttp: true }).get(url),
      ).rejects.toMatchObject({ name: 'OutboundUrlError', reason: 'private' })
    }

    // Alias preventPrivateNetworks behaves identically and rejects plain http:// by default
    await expect(
      Http.preventPrivateNetworks().get('http://93.184.216.34/'),
    ).rejects.toMatchObject({ name: 'OutboundUrlError', reason: 'scheme' })
  })

  test('blocks hostnames resolving to private IPs and pins resolved public IP against DNS rebinding', async () => {
    // Hostname resolving to a private IP is rejected before fetch is ever called
    let fetchCalled = false
    globalThis.fetch = (async () => {
      fetchCalled = true
      return new Response('should never run')
    }) as typeof fetch

    await expect(
      Http.publicOnly({
        resolve: async () => ['10.1.2.3'],
      }).get('https://rebind.example.com/webhook'),
    ).rejects.toMatchObject({ name: 'OutboundUrlError', reason: 'private' })
    expect(fetchCalled).toBe(false)

    // Public resolved IP is pinned in the fetch target URL with original Host header and TLS SNI
    let seenUrl = ''
    let seenHost = ''
    let seenServerName = ''
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit & { tls?: { serverName?: string } }) => {
      seenUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      seenHost = new Headers(init?.headers).get('host') ?? ''
      seenServerName = init?.tls?.serverName ?? ''
      return Response.json({ ok: true })
    }) as typeof fetch

    const res = await Http.publicOnly({
      resolve: async () => ['93.184.216.34'],
    }).get('https://api.example.com/v1/hooks')

    expect(res.ok()).toBe(true)
    expect(res.json('ok')).toBe(true)
    expect(seenUrl).toBe('https://93.184.216.34/v1/hooks')
    expect(seenHost).toBe('api.example.com')
    expect(seenServerName).toBe('api.example.com')
  })

  test('blocks redirects to private metadata endpoints and never retries OutboundUrlError', async () => {
    let attempts = 0
    globalThis.fetch = (async () => {
      attempts++
      return new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      })
    }) as typeof fetch

    await expect(
      Http.publicOnly({
        allowHttp: true,
        resolve: async () => ['93.184.216.34'],
      }).retry(3, 0).get('https://public.example.com/start'),
    ).rejects.toMatchObject({ name: 'OutboundUrlError', reason: 'private' })

    // Must fail immediately without retrying SSRF violation
    expect(attempts).toBe(1)
  })
})

describe('Cross-origin redirect header stripping (always active)', () => {
  test('strips Authorization, Cookie, and Proxy-Authorization on cross-origin redirect even without maxRedirects()', async () => {
    let targetHeaders: Record<string, string> = {}
    let sameOriginHeaders: Record<string, string> = {}

    const targetServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        targetHeaders = Object.fromEntries(req.headers.entries())
        return Response.json({ reached: 'target' })
      },
    })

    const originServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const pathname = new URL(req.url).pathname
        if (pathname === '/cross-origin') {
          return new Response(null, {
            status: 302,
            headers: { location: `http://127.0.0.1:${targetServer.port}/landing` },
          })
        }
        if (pathname === '/same-origin') {
          return new Response(null, {
            status: 302,
            headers: { location: '/same-origin-final' },
          })
        }
        sameOriginHeaders = Object.fromEntries(req.headers.entries())
        return Response.json({ reached: 'same-origin' })
      },
    })

    try {
      // Notice: NO .maxRedirects() set!
      const crossRes = await Http.withHeaders({
        'Authorization': 'Bearer super-secret',
        'Cookie': 'session=secret-cookie',
        'Proxy-Authorization': 'Basic cHJveHk6c2VjcmV0',
        'X-Trace-Id': 'trace-123',
      }).get(`http://127.0.0.1:${originServer.port}/cross-origin`)

      expect(crossRes.ok()).toBe(true)
      expect(crossRes.json('reached')).toBe('target')
      expect(targetHeaders.authorization).toBeUndefined()
      expect(targetHeaders.cookie).toBeUndefined()
      expect(targetHeaders['proxy-authorization']).toBeUndefined()
      expect(targetHeaders['x-trace-id']).toBe('trace-123')

      // Same-origin redirect retains Authorization and Cookie
      const sameRes = await Http.withHeaders({
        Authorization: 'Bearer super-secret',
        Cookie: 'session=secret-cookie',
      }).get(`http://127.0.0.1:${originServer.port}/same-origin`)

      expect(sameRes.ok()).toBe(true)
      expect(sameOriginHeaders.authorization).toBe('Bearer super-secret')
      expect(sameOriginHeaders.cookie).toBe('session=secret-cookie')
    }
    finally {
      originServer.stop(true)
      targetServer.stop(true)
    }
  })
})
