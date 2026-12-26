import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

let upstream: ReturnType<typeof Bun.serve>
let base: string

beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)

      if (url.pathname === '/redirect')
        return new Response(null, { status: 302, headers: { Location: 'https://example.com/next' } })

      if (url.pathname === '/encoded')
        return new Response('encoded-body', { headers: { 'content-encoding': 'identity', 'x-upstream': 'yes' } })

      if (url.pathname === '/gzipped' && req.headers.get('accept-encoding')?.includes('gzip'))
        return new Response(Bun.gzipSync('page '.repeat(500)), { headers: { 'content-encoding': 'gzip', 'vary': 'Accept-Encoding' } })

      const body = req.method === 'GET' || req.method === 'HEAD' ? null : await req.text()
      return Response.json({
        method: req.method,
        path: url.pathname,
        search: url.search,
        body,
        host: req.headers.get('host'),
        forwardedHost: req.headers.get('x-forwarded-host'),
        forwardedProto: req.headers.get('x-forwarded-proto'),
        forwardedFor: req.headers.get('x-forwarded-for'),
        forwardedPort: req.headers.get('x-forwarded-port'),
        forwardedPrefix: req.headers.get('x-forwarded-prefix'),
        cloudflareVisitor: req.headers.get('cf-connecting-ip'),
        acceptEncoding: req.headers.get('accept-encoding'),
      })
    },
  })
  base = `http://127.0.0.1:${upstream.port}`
})

afterAll(() => {
  upstream.stop(true)
})

describe('isApiBoundRequest', () => {
  test('matches the canonical /api/ prefix', async () => {
    const { isApiBoundRequest } = await import('../src/proxy')
    const req = new Request('http://localhost/api/users')
    expect(isApiBoundRequest(req, '/api/users')).toBe(true)
  })

  test('matches any non-GET/HEAD verb regardless of path', async () => {
    const { isApiBoundRequest } = await import('../src/proxy')
    expect(isApiBoundRequest(new Request('http://localhost/', { method: 'POST' }), '/')).toBe(true)
    expect(isApiBoundRequest(new Request('http://localhost/x', { method: 'PUT' }), '/x')).toBe(true)
    expect(isApiBoundRequest(new Request('http://localhost/x', { method: 'PATCH' }), '/x')).toBe(true)
    expect(isApiBoundRequest(new Request('http://localhost/x', { method: 'DELETE' }), '/x')).toBe(true)
  })

  test('does not match GET/HEAD page requests', async () => {
    const { isApiBoundRequest } = await import('../src/proxy')
    expect(isApiBoundRequest(new Request('http://localhost/'), '/')).toBe(false)
    expect(isApiBoundRequest(new Request('http://localhost/docs', { method: 'HEAD' }), '/docs')).toBe(false)
  })

  test('requires the /api/ prefix, not just /api*', async () => {
    const { isApiBoundRequest } = await import('../src/proxy')
    expect(isApiBoundRequest(new Request('http://localhost/apifoo'), '/apifoo')).toBe(false)
  })
})

describe('proxyToBackend', () => {
  test('forwards method, path, query string and body', async () => {
    const { proxyToBackend } = await import('../src/proxy')
    const req = new Request('http://frontend.test/api/users?page=2', {
      method: 'POST',
      body: JSON.stringify({ name: 'Chris' }),
      headers: { 'content-type': 'application/json' },
    })
    const resp = await proxyToBackend(req, base)
    const echo = await resp.json() as any
    expect(echo.method).toBe('POST')
    expect(echo.path).toBe('/api/users')
    expect(echo.search).toBe('?page=2')
    expect(echo.body).toBe(JSON.stringify({ name: 'Chris' }))
  })

  test('sets x-forwarded-host/proto and drops the inbound host header', async () => {
    const { proxyToBackend } = await import('../src/proxy')
    const req = new Request('http://frontend.test/api/ping', {
      headers: { host: 'frontend.test' },
    })
    const resp = await proxyToBackend(req, base)
    const echo = await resp.json() as any
    expect(echo.forwardedHost).toBe('frontend.test')
    expect(echo.forwardedProto).toBe('http')
    // fetch re-derives host from the upstream target; the original must not leak.
    expect(echo.host).not.toContain('frontend.test')
  })

  test('appends the socket peer it saw to X-Forwarded-For', async () => {
    // The backend trusts this hop (loopback), so the last entry is the one it
    // believes. Forwarded untouched, a client reaching the views port directly
    // wrote that entry itself.
    const { registerPeerSource } = await import('@stacksjs/bun-router')
    const { proxyToBackend } = await import('../src/proxy')
    const front = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req, server) {
        registerPeerSource(server)
        const url = new URL(req.url)
        // A rewrite proxies a copy, which has no socket of its own.
        if (url.pathname === '/rewritten')
          return proxyToBackend(new Request(new URL('/api/target', url), req), base, undefined, req)
        return proxyToBackend(req, base)
      },
    })
    try {
      const via = async (path: string, headers: Record<string, string> = {}) =>
        (await (await fetch(`http://127.0.0.1:${front.port}${path}`, { headers })).json() as any).forwardedFor

      expect(await via('/api/ping', { 'x-forwarded-for': '198.51.100.1' })).toBe('198.51.100.1, 127.0.0.1')
      expect(await via('/api/ping')).toBe('127.0.0.1')
      expect(await via('/rewritten', { 'x-forwarded-for': '198.51.100.1' })).toBe('198.51.100.1, 127.0.0.1')
    }
    finally {
      front.stop(true)
    }
  })

  test('viewClientAddress resolves a view\'s ip from the peer, not a client-written prefix', async () => {
    const { viewClientAddress } = await import('../src/proxy')
    const views = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req, server) => new Response(viewClientAddress(req, server) ?? ''),
    })
    try {
      const ip = async (headers: Record<string, string> = {}) =>
        (await fetch(`http://127.0.0.1:${views.port}/`, { headers })).text()

      expect(await ip()).toBe('127.0.0.1')
      // Loopback is the gateway, so the hop it appended counts and the prefix does not.
      expect(await ip({ 'x-forwarded-for': '198.51.100.1, 203.0.113.7' })).toBe('203.0.113.7')
    }
    finally {
      views.stop(true)
    }
  })

  test('strips spoofed X-Forwarded-For when there is no socket peer', async () => {
    const { proxyToBackend } = await import('../src/proxy')
    const req = new Request('http://frontend.test/api/ping', { headers: { 'x-forwarded-for': '203.0.113.7' } })
    const echo = await (await proxyToBackend(req, base)).json() as any
    expect(echo.forwardedFor).toBeNull()
  })

  test('does not follow upstream redirects', async () => {
    const { proxyToBackend } = await import('../src/proxy')
    const resp = await proxyToBackend(new Request('http://frontend.test/redirect'), base)
    expect(resp.status).toBe(302)
    expect(resp.headers.get('Location')).toBe('https://example.com/next')
  })

  test('believes the same proxies clientAddress() does', async () => {
    const { registerPeerSource } = await import('@stacksjs/bun-router')
    const { config } = await import('@stacksjs/config')
    const { proxyToBackend } = await import('../src/proxy')
    const peers = new WeakMap<Request, string>()
    registerPeerSource({ requestIP: (req: Request) => peers.has(req) ? { address: peers.get(req)!, port: 1, family: 'IPv4' } : null } as never)
    const from = async (peer: string) => {
      const req = new Request('http://frontend.test/api/ping', { headers: { 'x-forwarded-for': '203.0.113.7', 'cf-connecting-ip': '203.0.113.7' } })
      peers.set(req, peer)
      return await (await proxyToBackend(req, base)).json() as any
    }
    const security = config.security as { trustedProxies?: string[] }
    const configured = security.trustedProxies
    try {
      security.trustedProxies = undefined
      // A load balancer on the private network, with nothing configured.
      expect((await from('10.0.0.5')).forwardedFor).toBe('203.0.113.7, 10.0.0.5')
      expect((await from('198.51.100.9')).forwardedFor).toBe('198.51.100.9')
      expect((await from('198.51.100.9')).cloudflareVisitor).toBeNull()
      // Cloudflare names the visitor, and is recognised by its own addresses.
      expect((await from('104.16.0.1')).cloudflareVisitor).toBe('203.0.113.7')

      security.trustedProxies = ['2001:db8::/32']
      expect((await from('2001:db8::5')).forwardedFor).toContain('203.0.113.7')
      expect((await from('2001:db9::5')).forwardedFor).not.toContain('203.0.113.7')
      expect((await from('10.0.0.5')).forwardedFor).toBe('10.0.0.5')
      expect((await from('127.0.0.1')).forwardedFor).toBe('203.0.113.7, 127.0.0.1')

      security.trustedProxies = ['*']
      expect((await from('198.51.100.9')).forwardedFor).toBe('203.0.113.7, 198.51.100.9')
    }
    finally {
      security.trustedProxies = configured
    }
  })

  test('passes a compressed response on compressed, and only to a client that asked', async () => {
    const { proxyToBackend } = await import('../src/proxy')
    const zipped = await proxyToBackend(new Request('http://frontend.test/gzipped', { headers: { 'accept-encoding': 'gzip' } }), base)
    expect(zipped.headers.get('content-encoding')).toBe('gzip')
    const bytes = new Uint8Array(await zipped.arrayBuffer())
    expect(bytes.length).toBeLessThan(500)
    expect(new TextDecoder().decode(Bun.gunzipSync(bytes))).toBe('page '.repeat(500))

    const plain = await (await proxyToBackend(new Request('http://frontend.test/gzipped'), base)).json() as any
    expect(plain.acceptEncoding).toBe('identity')
  })

  test('strips content-length and keeps the content-encoding the body still has', async () => {
    const { proxyToBackend } = await import('../src/proxy')
    const resp = await proxyToBackend(new Request('http://frontend.test/encoded'), base)
    expect(resp.headers.get('content-length')).toBeNull()
    expect(resp.headers.get('content-encoding')).toBe('identity')
    // Other upstream headers pass through untouched.
    expect(resp.headers.get('x-upstream')).toBe('yes')
    expect(await resp.text()).toBe('encoded-body')
  })

  test('stripPrefix removes the route prefix before forwarding', async () => {
    const { proxyToBackend } = await import('../src/proxy')
    const nested = await proxyToBackend(new Request('http://frontend.test/docs/guide'), base, '/docs')
    expect(((await nested.json()) as any).path).toBe('/guide')

    const bare = await proxyToBackend(new Request('http://frontend.test/docs'), base, '/docs')
    expect(((await bare.json()) as any).path).toBe('/')
  })

  test.each([false, true])('cancels an upstream stream when the incoming request is aborted (rewritten: %s)', async (rewritten) => {
    const { proxyToBackend } = await import('../src/proxy')
    let heartbeat: ReturnType<typeof setInterval> | undefined
    let onCancelled!: () => void
    const cancelled = new Promise<void>((resolve) => { onCancelled = resolve })
    const backend = Bun.serve({
      port: 0,
      fetch() {
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: ready\n\n'))
            heartbeat = setInterval(() => controller.enqueue(new TextEncoder().encode(': heartbeat\n\n')), 20)
          },
          cancel() { onCancelled(); clearInterval(heartbeat) },
        }), { headers: { 'content-type': 'text/event-stream' } })
      },
    })
    const abort = new AbortController()
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      const incoming = new Request('http://frontend.test/events', { signal: abort.signal })
      const request = rewritten ? new Request('http://frontend.test/rewritten/events') : incoming
      const response = await proxyToBackend(request, `http://127.0.0.1:${backend.port}`, undefined, incoming)
      reader = response.body!.getReader()
      expect((await reader.read()).done).toBe(false)
      abort.abort()
      await expect(reader.read()).rejects.toThrow()
      await cancelled
    }
    finally {
      clearInterval(heartbeat)
      await reader?.cancel().catch(() => {})
      reader?.releaseLock()
      backend.stop(true)
    }
  })

  test('cancels an upstream request before its response headers arrive', async () => {
    const { proxyToBackend } = await import('../src/proxy')
    let started!: () => void
    const ready = new Promise<void>((resolve) => { started = resolve })
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const backend = Bun.serve({ port: 0, async fetch() { started(); await held; return new Response('late') } })
    const abort = new AbortController()
    const deadline = setTimeout(() => { release() }, 1000)
    try {
      const response = proxyToBackend(new Request('http://frontend.test/slow', { signal: abort.signal }), `http://127.0.0.1:${backend.port}`)
      await ready
      abort.abort()
      await expect(response).rejects.toThrow()
    }
    finally { clearTimeout(deadline); release(); backend.stop(true) }
  })

  test('rejects a pre-aborted incoming request', async () => {
    const { proxyToBackend } = await import('../src/proxy')
    const abort = new AbortController()
    abort.abort()
    await expect(proxyToBackend(new Request('http://frontend.test/events', { signal: abort.signal }), base)).rejects.toThrow()
  })

  test('rejects when the backend is unreachable (callers return 502)', async () => {
    const { proxyToBackend } = await import('../src/proxy')
    // Port 1 is never bound; connection is refused immediately.
    expect(proxyToBackend(new Request('http://frontend.test/api/users'), 'http://127.0.0.1:1')).rejects.toThrow()
  })
})

test('an untrusted peer cannot name the port or prefix the backend builds links from', async () => {
  const { proxyToBackend } = await import('../src/proxy')
  const req = new Request('http://frontend.test/api/ping', { headers: { 'x-forwarded-port': '8443', 'x-forwarded-prefix': '/evil', 'x-forwarded-host': 'evil.test' } })
  const echo = await (await proxyToBackend(req, base)).json() as any
  expect(echo).toMatchObject({ forwardedPort: null, forwardedPrefix: null, forwardedHost: 'frontend.test' })
})

describe('the proxy timeout', () => {
  function upload(chunks: number, everyMs: number, then: 'end' | 'stall' = 'end'): Request {
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent === chunks) {
          if (then === 'end')
            return controller.close()
          return new Promise(() => {})
        }
        await Bun.sleep(everyMs)
        sent++
        controller.enqueue(new TextEncoder().encode('chunk '))
      },
    })
    return new Request('http://frontend.test/api/upload', { method: 'POST', headers: { accept: 'application/json' }, body, duplex: 'half' } as RequestInit)
  }

  test('does not count the time an upload takes', async () => {
    const { proxyToBackend } = await import('../src/proxy')
    const response = await proxyToBackend(upload(6, 60), base, undefined, undefined, { timeoutMs: 200 })
    expect(response.status).toBe(200)
    expect((await response.json() as any).body).toBe('chunk '.repeat(6))
  })

  test('answers 408 when the client stops sending, and 504 when the backend stays silent', async () => {
    const { proxyToBackend } = await import('../src/proxy')
    expect((await proxyToBackend(upload(1, 1, 'stall'), base, undefined, undefined, { timeoutMs: 100 })).status).toBe(408)

    const hung = Bun.serve({ port: 0, fetch: async (req) => {
      await req.text()
      return new Promise<Response>(() => {})
    } })
    try {
      expect((await proxyToBackend(upload(2, 1), `http://127.0.0.1:${hung.port}`, undefined, undefined, { timeoutMs: 100 })).status).toBe(504)
    }
    finally {
      await hung.stop(true)
    }
  })
})
