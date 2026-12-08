import { afterEach, describe, expect, it } from 'bun:test'
import {
  back,
  buildContentDisposition,
  clearUrlDefaults,
  createConvertEmptyStringsToNullMiddleware,
  createEarlyHintsResponse,
  createIdempotencyMiddleware,
  createSetCacheHeadersMiddleware,
  createStacksRouter,
  createTrimStringsMiddleware,
  createTrustHostsMiddleware,
  createTrustProxiesMiddleware,
  EarlyHintsResponse,
  encodeRfc5987Value,
  enhanceRequest,
  formatEarlyHintsLinks,
  generateWayfinderRoutes,
  isSameOriginUrl,
  MemoryIdempotencyStore,
  PathParamError,
  redirect,
  safePathParam,
  sanitizePathParam,
  signUrl,
  UrlHelpers,
  verifySignedUrl,
  verifySignedUrlMiddleware,
  withPreloadHints,
} from '../src'

const prevAppKey = process.env.APP_KEY
const prevSignedSecret = process.env.STACKS_SIGNED_URL_SECRET
const prevAppUrl = process.env.APP_URL

afterEach(() => {
  clearUrlDefaults()
  if (prevAppKey === undefined) delete process.env.APP_KEY
  else process.env.APP_KEY = prevAppKey
  if (prevSignedSecret === undefined) delete process.env.STACKS_SIGNED_URL_SECRET
  else process.env.STACKS_SIGNED_URL_SECRET = prevSignedSecret
  if (prevAppUrl === undefined) delete process.env.APP_URL
  else process.env.APP_URL = prevAppUrl
})

describe('Early Hints Link header injection & RFC 8288 edge cases', () => {
  it('rejects CRLF, NUL, DEL, and C0 control characters across every hint field', () => {
    const unsafeValues = ['\r\nX-Injected: 1', 'ok\nline2', 'ok\rline2', 'bad\x00byte', 'bad\x1Fctrl', 'bad\x7Fdel']

    for (const bad of unsafeValues) {
      expect(() => formatEarlyHintsLinks({ href: `/app.css${bad}`, as: 'style' })).toThrow(TypeError)
      expect(() => formatEarlyHintsLinks({ href: '/app.css', rel: `preload${bad}` })).toThrow(TypeError)
      expect(() => formatEarlyHintsLinks({ href: '/app.css', as: `style${bad}` })).toThrow(TypeError)
      expect(() => formatEarlyHintsLinks({ href: '/app.css', type: `text/css${bad}` })).toThrow(TypeError)
      expect(() => formatEarlyHintsLinks({ href: '/app.css', crossorigin: `anonymous${bad}` as any })).toThrow(TypeError)
      expect(() => formatEarlyHintsLinks({ href: '/app.css', fetchpriority: `high${bad}` as any })).toThrow(TypeError)
      expect(() => formatEarlyHintsLinks({ href: '/app.css', media: `(min-width: 1px)${bad}` })).toThrow(TypeError)
      expect(() => formatEarlyHintsLinks({ href: '/img.png', imagesrcset: `/a.png 1x${bad}` })).toThrow(TypeError)
      expect(() => formatEarlyHintsLinks({ href: '/img.png', imagesizes: `100vw${bad}` })).toThrow(TypeError)
    }
  })

  it('rejects angle brackets and empty/whitespace-only href values', () => {
    expect(() => formatEarlyHintsLinks({ href: '' })).toThrow(TypeError)
    expect(() => formatEarlyHintsLinks({ href: '   ' })).toThrow(TypeError)
    expect(() => formatEarlyHintsLinks({ href: '/a.css>; rel=evil; <http://x' })).toThrow(TypeError)
    expect(() => formatEarlyHintsLinks({ href: '<https://evil.test/x.js>' })).toThrow(TypeError)
  })

  it('properly quotes and backslash-escapes special characters in Link parameters', () => {
    const [link] = formatEarlyHintsLinks({
      href: '  /assets/hero.webp  ',
      rel: 'preload custom',
      as: 'image',
      type: 'image/webp; charset="utf-8"',
      crossorigin: 'use-credentials',
      fetchpriority: 'high',
      media: '(min-width: 600px) and "screen\\all"',
      imagesrcset: '/hero-1x.webp 1x, /hero-2x.webp 2x',
      imagesizes: '(max-width: 600px) 100vw, 50vw',
      nopush: true,
    })

    expect(link).toBe(
      '</assets/hero.webp>; rel="preload custom"; as=image; type="image/webp; charset=\\"utf-8\\""; crossorigin=use-credentials; fetchpriority=high; media="(min-width: 600px) and \\"screen\\\\all\\""; imagesrcset="/hero-1x.webp 1x, /hero-2x.webp 2x"; imagesizes="(max-width: 600px) 100vw, 50vw"; nopush',
    )
  })

  it('constructs EarlyHintsResponse with 103 semantics and handles immutable responses in withPreloadHints', () => {
    const res = createEarlyHintsResponse([
      { href: '/a.css', as: 'style' },
      { href: '/b.woff2', as: 'font', crossorigin: true },
    ], { 'X-Trace': 'abc' })

    expect(res).toBeInstanceOf(Response)
    expect(res).toBeInstanceOf(EarlyHintsResponse)
    expect(res.status).toBe(103)
    expect(res.statusText).toBe('Early Hints')
    expect(res.ok).toBe(false)
    expect(Object.isFrozen(res.links)).toBe(true)
    expect(res.links).toHaveLength(2)
    expect(res.headers.get('x-trace')).toBe('abc')
    expect(res.headers.get('link')).toContain('</a.css>; rel=preload; as=style')
    expect(res.headers.get('link')).toContain('</b.woff2>; rel=preload; as=font; crossorigin')

    // No-op for empty hint array returns the exact same Response reference
    const base = new Response('hello', { status: 201 })
    expect(withPreloadHints(base, [])).toBe(base)

    // Immutable Response headers (throwing on append) are rebuilt preserving status & headers
    const rawHeaders = new Headers({ Location: 'https://example.test/next' })
    const immutableRes = {
      body: null,
      status: 302,
      statusText: 'Found',
      headers: {
        append: () => { throw new TypeError('immutable headers') },
        [Symbol.iterator]: () => rawHeaders[Symbol.iterator](),
      },
    } as unknown as Response
    const hinted = withPreloadHints(immutableRes, { href: '/next.js', as: 'script' })
    expect(hinted).toBeInstanceOf(Response)
    expect(hinted.status).toBe(302)
    expect(hinted.headers.get('location')).toBe('https://example.test/next')
    expect(hinted.headers.get('link')).toBe('</next.js>; rel=preload; as=script')
  })
})

describe('HTTP Middleware deep edge cases', () => {
  it('TrimStrings and ConvertEmptyStringsToNull handle nested objects, arrays, null-prototype objects, and dotted exceptions', async () => {
    const trim = createTrimStringsMiddleware({ except: ['code', 'user.raw_note'] })
    const emptyToNull = createConvertEmptyStringsToNullMiddleware({ except: ['keep_empty', 'user.empty_ok'] })

    const nullProto = Object.assign(Object.create(null), { inner: '  trimmed  ', blank: '   ' })
    const req = enhanceRequest(new Request('http://localhost/submit?q=%20hi%20&empty=%20%20') as any)
    req.jsonBody = {
      name: '  Alice  ',
      password: '  s3cr3t  ',
      current_password: '  old  ',
      password_confirmation: '  s3cr3t  ',
      code: '  preserve  ',
      keep_empty: '   ',
      tags: ['  one ', '   ', 42, false, null],
      user: {
        raw_note: '  keep spaces  ',
        empty_ok: '   ',
        bio: '   ',
      },
      nullProto,
    }
    req._allInputCache = { stale: true }

    await trim(req, async () => {
      expect(req._allInputCache).toBeUndefined()
      return await emptyToNull(req, async () => new Response('ok'))
    })

    const body = req.jsonBody as Record<string, any>
    expect(body.name).toBe('Alice')
    expect(body.password).toBe('  s3cr3t  ')
    expect(body.current_password).toBe('  old  ')
    expect(body.password_confirmation).toBe('  s3cr3t  ')
    expect(body.code).toBe('  preserve  ')
    expect(body.keep_empty).toBe('')
    expect(body.tags).toEqual(['one', null, 42, false, null])
    expect(body.user.raw_note).toBe('  keep spaces  ')
    expect(body.user.empty_ok).toBe('')
    expect(body.user.bio).toBeNull()
    expect(Object.getPrototypeOf(body.nullProto)).toBeNull()
    expect(body.nullProto.inner).toBe('trimmed')
    expect(body.nullProto.blank).toBeNull()
    expect((req.query as Record<string, unknown>).q).toBe('hi')
    expect((req.query as Record<string, unknown>).empty).toBeNull()

    // includePasswords: true trims password fields too
    const trimAll = createTrimStringsMiddleware({ includePasswords: true })
    const req2 = enhanceRequest(new Request('http://localhost/pw') as any)
    req2.jsonBody = { password: '  abc  ' }
    await trimAll(req2, async () => new Response('ok'))
    expect((req2.jsonBody as Record<string, unknown>).password).toBe('abc')
  })

  it('TrustHosts enforces exact, wildcard, regex, and IPv6 hosts and rejects host/port spoofing', async () => {
    const mw = createTrustHostsMiddleware({
      hosts: ['example.com', '*.trusted.test', '[::1]', /^tenant-\d+\.internal$/],
    })
    const ok = async () => new Response('ok', { status: 200 })

    const allowedHosts = [
      'example.com',
      'EXAMPLE.COM',
      'example.com:8443',
      'sub.trusted.test',
      'a.b.trusted.test:3000',
      '[::1]',
      '[::1]:3000',
      'tenant-42.internal:8080',
    ]

    for (const host of allowedHosts) {
      const req = enhanceRequest(new Request('http://placeholder/test', { headers: { Host: host } }) as any)
      const res = await mw(req, ok)
      expect(res?.status).toBe(200)
    }

    const rejectedHosts = [
      'trusted.test', // wildcard *.trusted.test must not match apex
      'evil-trusted.test',
      'evil.example.com',
      'example.com@evil.test',
      'example.com/evil',
      'example.com\\evil',
      'example.com:notaport',
      'example.com:80:443',
      'example.com:0',
      'example.com:65536',
      'example.com:',
      '[::1]evil.com',
      '[::1]:abc',
      '[::1]:99999',
      '[::1',
      'tenant-abc.internal',
    ]

    for (const host of rejectedHosts) {
      const req = enhanceRequest(new Request('http://placeholder/test', { headers: { Host: host } }) as any)
      const res = await mw(req, ok)
      expect(res?.status).toBe(400)
    }
  })

  it('TrustProxies validates CIDR ranges, IPv6-mapped IPv4, right-to-left XFF chains, and ignores untrusted peers', async () => {
    const mw = createTrustProxiesMiddleware({
      proxies: ['10.0.0.0/8', '192.168.10.0/24', '172.16.5.5'],
    })
    const ok = async () => new Response('ok')

    // Untrusted peer cannot spoof X-Forwarded-* headers
    const untrusted = enhanceRequest(new Request('http://localhost/test', {
      headers: {
        'X-Forwarded-For': '1.2.3.4',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'spoofed.example.com',
        'X-Forwarded-Port': '443',
      },
    }) as any) as any
    untrusted._peerAddress = '203.0.113.99'
    await mw(untrusted, ok)
    expect(untrusted._trustedProxy).toBe(false)
    expect(untrusted._trustedClientIp).toBe('203.0.113.99')
    expect(untrusted._forwardedProto).toBeUndefined()
    expect(untrusted._forwardedHost).toBeUndefined()
    expect(untrusted._forwardedPort).toBeUndefined()

    // Trusted peer via uppercase IPv6-mapped IPv4 + multi-hop XFF with spoofed leftmost entry;
    // rightmost X-Forwarded-Proto/Host is the value written by the trusted proxy.
    const chained = enhanceRequest(new Request('http://localhost/test', {
      headers: {
        'X-Forwarded-For': '6.6.6.6, 198.51.100.25, ::ffff:192.168.10.7, 10.20.30.40',
        'X-Forwarded-Proto': 'http, https',
        'X-Forwarded-Host': 'spoofed.evil, app.example.com',
        'X-Forwarded-Port': '8443',
      },
    }) as any) as any
    chained._peerAddress = '::FFFF:10.0.0.2'
    await mw(chained, ok)
    expect(chained._trustedProxy).toBe(true)
    expect(chained._trustedClientIp).toBe('198.51.100.25')
    expect(chained.ip).toBe('198.51.100.25')
    expect(chained._forwardedProto).toBe('https')
    expect(chained._forwardedHost).toBe('app.example.com')
    expect(chained._forwardedPort).toBe(8443)

    // Rejects invalid proto, invalid port (>65535 or 0), and whitespace in forwarded host
    const invalidMeta = enhanceRequest(new Request('http://localhost/test', {
      headers: {
        'X-Forwarded-Proto': 'javascript',
        'X-Forwarded-Host': 'bad host',
        'X-Forwarded-Port': '70000',
      },
    }) as any) as any
    invalidMeta._peerAddress = '172.16.5.5'
    await mw(invalidMeta, ok)
    expect(invalidMeta._trustedProxy).toBe(true)
    expect(invalidMeta._forwardedProto).toBeUndefined()
    expect(invalidMeta._forwardedHost).toBeUndefined()
    expect(invalidMeta._forwardedPort).toBeUndefined()

    // Header subset restriction (`headers: ['for']`) ignores proto/host/port
    const forOnly = createTrustProxiesMiddleware({ proxies: '10.0.0.0/8', headers: ['for'] })
    const restricted = enhanceRequest(new Request('http://localhost/test', {
      headers: { 'X-Forwarded-For': '203.0.113.5', 'X-Forwarded-Proto': 'https', 'X-Forwarded-Port': '443' },
    }) as any) as any
    restricted._peerAddress = '10.1.2.3'
    await forOnly(restricted, ok)
    expect(restricted._trustedClientIp).toBe('203.0.113.5')
    expect(restricted._forwardedProto).toBeUndefined()
    expect(restricted._forwardedPort).toBeUndefined()
  })

  it('SetCacheHeaders evaluates ETag 304, HEAD 304, If-Match 412, If-Unmodified-Since 412, and POST If-None-Match 412', async () => {
    expect(() => createSetCacheHeadersMiddleware({ maxAge: -1 })).toThrow(RangeError)

    const mw = createSetCacheHeadersMiddleware({ public: true, maxAge: 60, sMaxAge: 120, etag: true })
    const lastMod = 'Wed, 21 Oct 2025 07:28:00 GMT'
    const handler = async () => new Response('hello-body', {
      status: 200,
      headers: { 'Content-Type': 'text/plain', 'Last-Modified': lastMod },
    })

    // Initial GET generates ETag and Cache-Control
    const first = await mw(enhanceRequest(new Request('http://localhost/item') as any), handler)
    expect(first?.status).toBe(200)
    const etag = first?.headers.get('etag')
    expect(etag).toBeTruthy()
    expect(first?.headers.get('cache-control')).toContain('public')

    // GET with matching If-None-Match -> 304 with empty body
    const notMod = await mw(
      enhanceRequest(new Request('http://localhost/item', { headers: { 'If-None-Match': `"other", ${etag}` } }) as any),
      handler,
    )
    expect(notMod?.status).toBe(304)
    expect(await notMod?.text()).toBe('')
    expect(notMod?.headers.get('content-type')).toBeNull()

    // HEAD with matching If-None-Match -> 304
    const headNotMod = await mw(
      enhanceRequest(new Request('http://localhost/item', { method: 'HEAD', headers: { 'If-None-Match': '*' } }) as any),
      handler,
    )
    expect(headNotMod?.status).toBe(304)

    // GET with If-Modified-Since >= Last-Modified -> 304
    const ims304 = await mw(
      enhanceRequest(new Request('http://localhost/item', { headers: { 'If-Modified-Since': lastMod } }) as any),
      handler,
    )
    expect(ims304?.status).toBe(304)

    // GET with stale If-Match -> 412
    const ifMatchFail = await mw(
      enhanceRequest(new Request('http://localhost/item', { headers: { 'If-Match': '"wrong-etag"' } }) as any),
      handler,
    )
    expect(ifMatchFail?.status).toBe(412)

    // GET with weak ETag in If-Match -> 412 per RFC 9110 §13.1.1 (strong comparison)
    const weakIfMatch = await mw(
      enhanceRequest(new Request('http://localhost/item', { headers: { 'If-Match': etag! } }) as any),
      handler,
    )
    expect(weakIfMatch?.status).toBe(412)

    // GET with strong ETag matching If-Match -> 200
    const strongHandler = async () => new Response('hello-body', {
      status: 200,
      headers: { 'Content-Type': 'text/plain', 'ETag': '"v1"', 'Last-Modified': lastMod },
    })
    const ifMatchOk = await mw(
      enhanceRequest(new Request('http://localhost/item', { headers: { 'If-Match': '"v1"' } }) as any),
      strongHandler,
    )
    expect(ifMatchOk?.status).toBe(200)

    // GET with If-Unmodified-Since earlier than Last-Modified -> 412
    const iusFail = await mw(
      enhanceRequest(new Request('http://localhost/item', {
        headers: { 'If-Unmodified-Since': 'Tue, 20 Oct 2025 00:00:00 GMT' },
      }) as any),
      handler,
    )
    expect(iusFail?.status).toBe(412)

    // POST with If-None-Match matching response's ETag -> 412 (not 304)
    const postPrecond = await mw(
      enhanceRequest(new Request('http://localhost/item', {
        method: 'POST',
        headers: { 'If-None-Match': '"v1"' },
      }) as any),
      async () => new Response('created', { status: 200, headers: { ETag: '"v1"' } }),
    )
    expect(postPrecond?.status).toBe(412)

    // Authenticated request downgrades public policy to private
    const authRes = await mw(
      enhanceRequest(new Request('http://localhost/item', {
        headers: { Authorization: 'Bearer secret' },
      }) as any),
      handler,
    )
    expect(authRes?.headers.get('cache-control')).toContain('private')
    expect(authRes?.headers.get('cdn-cache-control')).toBeNull()
  })

  it('IdempotencyKey handles replay, payload conflict (422), in-flight conflict (409), 5xx retry, 204, and store eviction', async () => {
    const store = new MemoryIdempotencyStore(2)
    const mw = createIdempotencyMiddleware({ store, ttlSeconds: 60 })
    let calls = 0

    const makePost = (key: string, body: unknown, path = '/orders') =>
      enhanceRequest(new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'Idempotency-Key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }) as any)

    // First POST executes handler
    const r1 = await mw(makePost('k1', { amount: 100 }), async () => {
      calls++
      return Response.json({ id: 'ord_1', calls }, { status: 201, headers: { 'X-Order': 'ord_1' } })
    })
    expect(r1?.status).toBe(201)
    expect(r1?.headers.get('idempotency-replayed')).toBeNull()
    expect(await r1?.json()).toEqual({ id: 'ord_1', calls: 1 })

    // Duplicate POST with identical payload replays without re-running handler
    const r2 = await mw(makePost('k1', { amount: 100 }), async () => {
      calls++
      return Response.json({ id: 'ord_2' }, { status: 201 })
    })
    expect(calls).toBe(1)
    expect(r2?.status).toBe(201)
    expect(r2?.headers.get('idempotency-replayed')).toBe('true')
    expect(r2?.headers.get('x-order')).toBe('ord_1')
    expect(await r2?.json()).toEqual({ id: 'ord_1', calls: 1 })

    // Same key with different payload -> 422
    const conflictPayload = await mw(makePost('k1', { amount: 999 }), async () => {
      calls++
      return new Response('should-not-run')
    })
    expect(conflictPayload?.status).toBe(422)
    expect(calls).toBe(1)

    // Same key with different path -> 422
    const conflictPath = await mw(makePost('k1', { amount: 100 }, '/other'), async () => new Response('no'))
    expect(conflictPath?.status).toBe(422)

    // Concurrent in-flight request with same key + payload -> 409
    let releaseFirst!: () => void
    const firstInFlight = mw(makePost('k-inflight', { x: 1 }), () => new Promise<Response>((resolve) => {
      releaseFirst = () => resolve(new Response(null, { status: 204 }))
    }))
    await new Promise(resolve => setTimeout(resolve, 5))
    const dupInFlight = await mw(makePost('k-inflight', { x: 1 }), async () => new Response('no'))
    expect(dupInFlight?.status).toBe(409)
    releaseFirst()
    const done204 = await firstInFlight
    expect(done204?.status).toBe(204)

    // Replay of 204 No Content preserves 204 and sets Idempotency-Replayed
    const replay204 = await mw(makePost('k-inflight', { x: 1 }), async () => new Response('no'))
    expect(replay204?.status).toBe(204)
    expect(replay204?.headers.get('idempotency-replayed')).toBe('true')

    // 5xx response is NOT cached by default, allowing subsequent retry to succeed
    const fail500 = await mw(makePost('k-err', { a: 1 }), async () => new Response('boom', { status: 503 }))
    expect(fail500?.status).toBe(503)
    const retryOk = await mw(makePost('k-err', { a: 1 }), async () => new Response('recovered', { status: 200 }))
    expect(retryOk?.status).toBe(200)
    expect(await retryOk?.text()).toBe('recovered')

    // Thrown error clears in-flight lock so retry can proceed
    await expect(mw(makePost('k-throw', { a: 1 }), async () => {
      throw new Error('db down')
    })).rejects.toThrow('db down')
    const afterThrow = await mw(makePost('k-throw', { a: 1 }), async () => new Response('ok'))
    expect(afterThrow?.status).toBe(200)

    // GET requests bypass idempotency entirely
    let getCalls = 0
    const getReq = () => enhanceRequest(new Request('http://localhost/items', {
      method: 'GET',
      headers: { 'Idempotency-Key': 'same-get-key' },
    }) as any)
    await mw(getReq(), async () => new Response(String(++getCalls)))
    await mw(getReq(), async () => new Response(String(++getCalls)))
    expect(getCalls).toBe(2)
  })
})

describe('Wayfinder codegen param encoding & missing required param edge cases', () => {
  it('encodes special chars, handles optional params, regex-meta extra keys, reserved names, and throws on missing required params', async () => {
    const router = createStacksRouter({ csrf: false })
    router.get('/users/{user}/files/{file}', () => 'ok').name('users.files.show')
    router.get('/docs/{section?}/{page?}', () => 'ok').name('docs.view')
    router.patch('/items/:id', () => 'ok').name('delete') // reserved JS keyword
    router.delete('/items/:id', () => 'ok').name('delete') // duplicate name/id collision

    const { code } = generateWayfinderRoutes(router, { baseUrl: 'https://api.example.com/' })
    const mod = await import(`data:text/typescript;base64,${Buffer.from(code).toString('base64')}`)

    // Encodes slashes, spaces, query chars, unicode, and $1 replacement patterns safely
    const encoded = mod.routes.users.files.show.url(
      { user: { getRouteKey: () => 'a/b?c#d' }, file: 'café $1 100%.pdf' },
      { download: true, tag: ['x', 'y'], skip: undefined, empty: null },
    )
    expect(encoded).toBe('https://api.example.com/users/a%2Fb%3Fc%23d/files/caf%C3%A9%20%241%20100%25.pdf?download=true&tag=x&tag=y')

    // Missing required parameter throws instead of silently leaking literal `{file}`
    expect(() => mod.routes.users.files.show.url({ user: 'alice' })).toThrow(/Missing required route parameter.*file/)
    expect(() => mod.routes.users.files.show.url({ user: 'alice', file: undefined })).toThrow(/Missing required route parameter.*file/)
    expect(() => mod.routes.users.files.show.url({ user: 'alice', file: null })).toThrow(/Missing required route parameter.*file/)

    // Colon-style required param missing throws too
    expect(() => mod.deleteRoute.url({})).toThrow(/Missing required route parameter.*id/)

    // Extra param keys containing regex metacharacters do not crash RegExp construction
    expect(mod.deleteRoute.url({ id: 7, 'filter[status]': 'open', 'a.b': '1' }))
      .toBe('https://api.example.com/items/7?filter%5Bstatus%5D=open&a.b=1')

    // Optional segments omitted vs partially/fully provided
    expect(mod.routes.docs.view.url()).toBe('https://api.example.com/docs')
    expect(mod.routes.docs.view.url({ section: 'guide' })).toBe('https://api.example.com/docs/guide')
    expect(mod.routes.docs.view.url({ section: 'guide', page: 'intro' })).toBe('https://api.example.com/docs/guide/intro')

    // Reserved identifier suffixed & form spoofing for PATCH
    expect(mod.deleteRoute.form({ id: 9 })).toEqual({
      action: 'https://api.example.com/items/9?_method=PATCH',
      method: 'post',
      fields: { _method: 'PATCH' },
    })
  })
})

describe('Signed URLs expiry, tampering, query reordering & middleware edge cases', () => {
  it('handles query reordering, tampering, expiry, duplicate params, and middleware status codes', async () => {
    process.env.APP_KEY = '0123456789abcdef0123456789abcdef'
    process.env.APP_URL = 'https://public.example.com'

    // Query parameter reordering must preserve signature validity
    const signed = signUrl('https://public.example.com/download?b=2&a=1&c=hello+world', { ttl: 300 })
    const parsed = new URL(signed)
    const reordered = `https://public.example.com/download?c=hello+world&signature=${parsed.searchParams.get('signature')}&a=1&expires=${parsed.searchParams.get('expires')}&b=2`
    expect(verifySignedUrl(reordered)).toEqual({ valid: true })

    // Reverse proxy TLS-termination: internal http:// origin matches APP_URL signature
    const behindProxy = `http://127.0.0.1:3000${parsed.pathname}${parsed.search}`
    expect(verifySignedUrl(behindProxy)).toEqual({ valid: true })
    expect(UrlHelpers.hasValidSignature(new Request(behindProxy))).toBe(true)

    // Tampered query value, path, or extra param fails
    expect(verifySignedUrl(signed.replace('a=1', 'a=2'))).toEqual({ valid: false, reason: 'invalid-signature' })
    expect(verifySignedUrl(signed.replace('/download', '/upload'))).toEqual({ valid: false, reason: 'invalid-signature' })
    expect(verifySignedUrl(`${signed}&admin=1`)).toEqual({ valid: false, reason: 'invalid-signature' })

    // Single-bit signature flip & non-hex garbage & odd-length hex
    const sig = parsed.searchParams.get('signature')!
    const flipped = (sig[0] === 'a' ? 'b' : 'a') + sig.slice(1)
    expect(verifySignedUrl(signed.replace(sig, flipped))).toEqual({ valid: false, reason: 'invalid-signature' })
    expect(verifySignedUrl(signed.replace(sig, `${sig.slice(0, -2)}zz`))).toEqual({ valid: false, reason: 'invalid-signature' })
    expect(verifySignedUrl(signed.replace(sig, sig.slice(0, -1)))).toEqual({ valid: false, reason: 'invalid-signature' })

    // Duplicate signature or duplicate expires parameters are rejected
    expect(verifySignedUrl(`${signed}&signature=${sig}`)).toEqual({ valid: false, reason: 'invalid-signature' })
    expect(verifySignedUrl(`${signed}&expires=9999999999`)).toEqual({ valid: false, reason: 'invalid-signature' })

    // Missing signature
    expect(verifySignedUrl('https://public.example.com/download?a=1')).toEqual({ valid: false, reason: 'missing-signature' })

    // Expired URL (past expiresAt)
    const expired = signUrl('https://public.example.com/verify', { expiresAt: Math.floor(Date.now() / 1000) - 10 })
    expect(verifySignedUrl(expired)).toEqual({ valid: false, reason: 'expired' })

    // The signature is checked before expiry, so only a link this app signed
    // is ever told it expired. A non-numeric `expires` under a signature for
    // another URL is a forgery; the same value under its own signature is expired.
    expect(verifySignedUrl(`https://public.example.com/verify?expires=notanumber&signature=${sig}`)).toEqual({ valid: false, reason: 'invalid-signature' })
    expect(verifySignedUrl(expired.replace(/expires=\d+/, 'expires=9999999999'))).toEqual({ valid: false, reason: 'invalid-signature' })
    expect(verifySignedUrl(signUrl('https://public.example.com/verify?expires=notanumber'))).toEqual({ valid: false, reason: 'expired' })

    // Middleware throws 410 Gone on expired, 401 Unauthorized on missing/tampered
    const expiredErr = await verifySignedUrlMiddleware(enhanceRequest(new Request(expired) as any)).catch(e => e)
    expect(expiredErr).toBeInstanceOf(Response)
    expect((expiredErr as Response).status).toBe(410)

    const missingErr = await verifySignedUrlMiddleware(enhanceRequest(new Request('https://public.example.com/verify') as any)).catch(e => e)
    expect(missingErr).toBeInstanceOf(Response)
    expect((missingErr as Response).status).toBe(401)

    // Protocol-relative URL & non-finite expiry rejected by signUrl
    expect(() => signUrl('//evil.example.com/x')).toThrow(/protocol-relative/)
    expect(() => signUrl('/x', { ttl: Number.POSITIVE_INFINITY })).toThrow(/finite/)
    expect(() => signUrl('/x', { expiresAt: Number.NaN })).toThrow(/finite/)

    // Missing/short secret throws on signUrl, fails closed on verifySignedUrl
    process.env.APP_KEY = 'short'
    delete process.env.STACKS_SIGNED_URL_SECRET
    expect(() => signUrl('/x')).toThrow(/APP_KEY/)
    expect(verifySignedUrl(signed)).toEqual({ valid: false, reason: 'invalid-signature' })
  })
})

describe('Response helpers filename sanitization, open-redirect safety & path sanitization', () => {
  it('sanitizes Content-Disposition filenames against CRLF, quotes, backslashes, and control chars', () => {
    const injected = buildContentDisposition('attachment', 'report\r\nX-Evil: 1; "quote"\\path\x00.pdf')
    expect(injected).not.toMatch(/[\r\n\x00-\x1F\x7F]/)
    expect(injected).toContain('attachment; filename="reportX-Evil: 1_ _quote__path.pdf"')
    expect(injected).toContain("filename*=UTF-8''")

    // Empty or control-only filename falls back safely to "download"
    expect(buildContentDisposition('inline', '\r\n\x00   ')).toBe('inline; filename="download"; filename*=UTF-8\'\'download')

    // RFC 5987 encodes sub-delims ' ( ) * !
    expect(encodeRfc5987Value("a'b(c)d*e!f")).toBe('a%27b%28c%29d%2Ae%21f')
  })

  it('blocks open-redirect vectors in isSameOriginUrl() and back()', () => {
    const reqUrl = 'https://app.example.com/account/edit'
    expect(isSameOriginUrl('/dashboard?tab=1', reqUrl)).toBe(true)
    expect(isSameOriginUrl('https://app.example.com/profile', reqUrl)).toBe(true)

    const attacks = [
      '',
      '   /dashboard',
      '//evil.example.com/phish',
      '/\\evil.example.com',
      'https://evil.example.com/phish',
      'http://app.example.com/downgrade',
      'https://app.example.com:8443/diff-port',
      'https://sub.app.example.com/diff-sub',
      'javascript:alert(1)',
      '/ok\r\nSet-Cookie: a=1',
      'https://app.example.com/a\x00b',
    ]
    for (const candidate of attacks) {
      expect(isSameOriginUrl(candidate, reqUrl)).toBe(false)
    }

    const maliciousReq = new Request(reqUrl, { headers: { Referer: '/\\evil.com' } })
    expect(back('/safe', maliciousReq).headers.get('location')).toBe('/safe')

    // RedirectResponse.withFragment replaces existing fragment cleanly
    const redir = redirect('/page#old').withFragment('##new-section')
    expect(redir.headers.get('location')).toBe('/page#new-section')
  })

  it('enforces all path-parameter sanitization rules and rejection reasons', () => {
    expect(sanitizePathParam('avatar-2026.png')).toBe('avatar-2026.png')
    expect(sanitizePathParam('..hidden')).toBe('..hidden')
    expect(sanitizePathParam('a/b/c.txt', { allowSlashes: true })).toBe('a/b/c.txt')

    const cases: Array<[unknown, string, { allowSlashes?: boolean, maxLength?: number }?]> = [
      [123, 'not-string'],
      ['', 'empty'],
      ['a'.repeat(256), 'too-long'],
      ['a'.repeat(11), 'too-long', { maxLength: 10 }],
      ['file\x00.png', 'null-byte'],
      ['file\n.png', 'control-char'],
      ['/etc/passwd', 'absolute-path'],
      ['\\windows\\system32', 'absolute-path'],
      ['C:\\boot.ini', 'absolute-path'],
      ['..', 'traversal'],
      ['a/../b', 'traversal', { allowSlashes: true }],
      ['a\\..\\b', 'traversal', { allowSlashes: true }],
      ['nested/file.txt', 'traversal'],
    ]

    for (const [val, expectedReason, opts] of cases) {
      try {
        sanitizePathParam(val, { ...opts, context: 'unit-test' })
        expect.unreachable(`Expected ${JSON.stringify(val)} to throw ${expectedReason}`)
      }
      catch (err) {
        expect(err).toBeInstanceOf(PathParamError)
        expect((err as PathParamError).reason).toBe(expectedReason)
      }
      expect(safePathParam(val, opts)).toBeNull()
    }
  })
})
