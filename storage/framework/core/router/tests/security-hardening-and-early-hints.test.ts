import { afterEach, describe, expect, test } from 'bun:test'
import process from 'node:process'
import { applyCompression } from '../../../defaults/app/Middleware/Compress'
import {
  back,
  createEarlyHintsResponse,
  createStacksRouter,
  EarlyHintsResponse,
  FLASH_DATA_COOKIE,
  FLASH_ERRORS_COOKIE,
  FLASH_INPUT_COOKIE,
  formatEarlyHintsLinks,
  getLimiterCacheSize,
  INTENDED_URL_COOKIE,
  isSameOriginUrl,
  MAX_LIMITER_CACHE,
  rateLimit,
  redirect,
  resetRateLimiters,
  response,
  runWithRequest,
  withPreloadHints,
} from '../src/index'

function getSetCookies(res: Response): string[] {
  return typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')!] : [])
}

afterEach(() => {
  resetRateLimiters()
})

describe('Open-redirect hardening (isSameOriginUrl, back, redirect.intended)', () => {
  const reqUrl = 'https://app.example.com/login'

  test('accepts genuine same-origin relative and absolute URLs', () => {
    expect(isSameOriginUrl('/dashboard', reqUrl)).toBe(true)
    expect(isSameOriginUrl('/posts?page=2#comments', reqUrl)).toBe(true)
    expect(isSameOriginUrl('https://app.example.com/settings', reqUrl)).toBe(true)
    expect(isSameOriginUrl('https://app.example.com:443/settings', reqUrl)).toBe(true)
  })

  test('rejects backslash bypasses, protocol-relative URLs, whitespace, control chars, and foreign origins', () => {
    const attacks = [
      '/\\evil.com',
      '\\\\evil.com',
      '/foo\\@evil.com',
      '//evil.com',
      '//app.example.com/path',
      ' /dashboard',
      '\t/dashboard',
      '\n/dashboard',
      '/dashboard\r\nSet-Cookie: evil=1',
      '/dashboard\x00/foo',
      '/dashboard\x7F',
      'https://evil.com/phish',
      'http://app.example.com/downgrade',
      'https://app.example.com@evil.com/phish',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      '',
    ]
    for (const candidate of attacks) {
      expect(isSameOriginUrl(candidate, reqUrl), `expected rejection for ${JSON.stringify(candidate)}`).toBe(false)
    }
  })

  test('back() blocks backslash and cross-origin Referer headers', () => {
    const evilReq = new Request('https://app.example.com/profile', {
      headers: { referer: '/\\evil.com/steal' },
    })
    expect(back('/home', evilReq).headers.get('location')).toBe('/home')

    const validReq = new Request('https://app.example.com/profile', {
      headers: { referer: 'https://app.example.com/settings?tab=security' },
    })
    expect(back('/home', validReq).headers.get('location')).toBe('https://app.example.com/settings?tab=security')
  })

  test('redirect().intended() rejects backslash/foreign cookies and fails closed when req is undefined', () => {
    const attackReq = new Request('https://app.example.com/login', {
      headers: { cookie: `${INTENDED_URL_COOKIE}=${encodeURIComponent('/\\evil.com')}` },
    })
    runWithRequest(attackReq as any, () => {
      expect(redirect().intended('/dashboard').headers.get('location')).toBe('/dashboard')
    })

    const safeReq = new Request('https://app.example.com/login', {
      headers: { cookie: `${INTENDED_URL_COOKIE}=${encodeURIComponent('/billing/invoices')}` },
    })
    runWithRequest(safeReq as any, () => {
      expect(redirect().intended('/dashboard').headers.get('location')).toBe('/billing/invoices')
    })

    // Request with cookie header but missing/empty url fails closed: allows safe relative path, rejects external or /\
    const urlLessEvil = { headers: new Headers({ cookie: `${INTENDED_URL_COOKIE}=${encodeURIComponent('https://evil.com')}` }), url: '' }
    runWithRequest(urlLessEvil as any, () => {
      expect(redirect().intended('/fallback').headers.get('location')).toBe('/fallback')
    })

    const urlLessBackslash = { headers: new Headers({ cookie: `${INTENDED_URL_COOKIE}=${encodeURIComponent('/\\evil.com')}` }), url: '' }
    runWithRequest(urlLessBackslash as any, () => {
      expect(redirect().intended('/fallback').headers.get('location')).toBe('/fallback')
    })

    const urlLessRelative = { headers: new Headers({ cookie: `${INTENDED_URL_COOKIE}=${encodeURIComponent('/account')}` }), url: '' }
    runWithRequest(urlLessRelative as any, () => {
      expect(redirect().intended('/fallback').headers.get('location')).toBe('/account')
    })
  })
})

describe('Secure flag on flash cookies & compression cookie ordering', () => {
  test('RedirectResponse flash cookies include Secure on HTTPS, behind a trusted proxy and at the configured https origin, and omit it on plain HTTP', () => {
    const httpsReq = new Request('https://app.example.com/submit')
    runWithRequest(httpsReq as any, () => {
      const res = redirect('/done').with('status', 'saved').withInput({ email: 'a@b.com', password: 'secret' }).withErrors({ name: 'Required' })
      const cookies = getSetCookies(res)
      expect(cookies.find(c => c.startsWith(`${FLASH_DATA_COOKIE}=`))).toContain('; Secure')
      expect(cookies.find(c => c.startsWith(`${FLASH_INPUT_COOKIE}=`))).toContain('; Secure')
      expect(cookies.find(c => c.startsWith(`${FLASH_ERRORS_COOKIE}=`))).toContain('; Secure')
    })

    // `X-Forwarded-Proto` counts once the TrustProxies middleware has vouched
    // for the peer that sent it, which it records on the request.
    const proxiedReq = new Request('http://internal.local/submit', {
      headers: { 'x-forwarded-proto': 'https' },
    })
    ;(proxiedReq as unknown as { _trustedProxy: boolean })._trustedProxy = true
    runWithRequest(proxiedReq as any, () => {
      const res = redirect('/done').with('ok', true)
      expect(getSetCookies(res).find(c => c.startsWith(`${FLASH_DATA_COOKIE}=`))).toContain('; Secure')
    })

    // From a peer nobody vouched for the same header is only a claim.
    const claimedReq = new Request('http://internal.local/submit', {
      headers: { 'x-forwarded-proto': 'https' },
    })
    runWithRequest(claimedReq as any, () => {
      const res = redirect('/done').with('ok', true)
      const cookie = getSetCookies(res).find(c => c.startsWith(`${FLASH_DATA_COOKIE}=`))
      expect(cookie).toBeDefined()
      expect(cookie).not.toContain('; Secure')
    })

    // A gateway that terminates TLS hands the request on as plain http. With
    // no TrustProxies set up, a request for the app's configured https origin
    // still gets Secure, as the CSRF cookie does; any other host does not.
    const appUrl = process.env.APP_URL
    process.env.APP_URL = 'https://app.example.com'
    try {
      const gatewayReq = new Request('http://127.0.0.1:3000/submit', { headers: { host: 'app.example.com' } })
      runWithRequest(gatewayReq as any, () => {
        const res = redirect('/done').with('ok', true)
        expect(getSetCookies(res).find(c => c.startsWith(`${FLASH_DATA_COOKIE}=`))).toContain('; Secure')
      })

      const otherHostReq = new Request('http://127.0.0.1:3000/submit', { headers: { host: 'other.example.net' } })
      runWithRequest(otherHostReq as any, () => {
        const res = redirect('/done').with('ok', true)
        const cookie = getSetCookies(res).find(c => c.startsWith(`${FLASH_DATA_COOKIE}=`))
        expect(cookie).toBeDefined()
        expect(cookie).not.toContain('; Secure')
      })
    }
    finally {
      if (appUrl === undefined)
        delete process.env.APP_URL
      else
        process.env.APP_URL = appUrl
    }

    const httpReq = new Request('http://localhost:3000/submit')
    runWithRequest(httpReq as any, () => {
      const res = redirect('/done').with('ok', true)
      const cookie = getSetCookies(res).find(c => c.startsWith(`${FLASH_DATA_COOKIE}=`))
      expect(cookie).toBeDefined()
      expect(cookie).not.toContain('; Secure')
    })

    // Explicit request passed to back() outside ALS still receives Secure flag
    const backRes = back('/home', new Request('https://app.example.com/form')).with('notice', 'updated')
    expect(getSetCookies(backRes).find(c => c.startsWith(`${FLASH_DATA_COOKIE}=`))).toContain('; Secure')
  })

  test('router preserves pending flash input cookie on compressed responses and adds Secure over HTTPS', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false })
    const largeBody = JSON.stringify({ message: 'saved '.repeat(300) })

    router.post('/flash-compressed', (req: any) => {
      req.flashInputExcept(['password'])
      return new Response(largeBody, {
        headers: { 'content-type': 'application/json' },
      })
    }).skipCsrf().middleware('compress')

    const res = await router.handleRequest(new Request('https://app.example.com/flash-compressed', {
      method: 'POST',
      headers: {
        'accept-encoding': 'gzip',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ title: 'Hello', password: 'hidden' }),
    }))

    expect(res.headers.get('content-encoding')).toBe('gzip')
    const cookies = getSetCookies(res)
    const flashCookie = cookies.find(c => c.startsWith(`${FLASH_INPUT_COOKIE}=`))
    expect(flashCookie).toBeDefined()
    expect(flashCookie).toContain('; Secure')
    expect(flashCookie).toContain('Hello')
    expect(flashCookie).not.toContain('hidden')

    const decoded = new TextDecoder().decode(Bun.gunzipSync(await res.bytes()))
    expect(decoded).toBe(largeBody)
  })
})

describe('Compression upgrades (zstd, streaming OOM cap, content-type rules)', () => {
  const payload = 'Stacks zstd & streaming compression test payload. '.repeat(60)

  test('negotiates zstd > br > gzip when zstd is offered and decompresses losslessly', async () => {
    const res = await applyCompression(
      new Request('http://localhost/data', { headers: { 'accept-encoding': 'gzip, br, zstd' } }),
      new Response(payload, { headers: { 'content-type': 'text/plain' } }),
    )
    expect(res.headers.get('content-encoding')).toBe('zstd')
    expect(res.headers.get('vary')).toContain('Accept-Encoding')
    const raw = await res.bytes()
    expect(new TextDecoder().decode(Bun.zstdDecompressSync(raw))).toBe(payload)

    // Respects explicit q-values when br > zstd
    const brRes = await applyCompression(
      new Request('http://localhost/data', { headers: { 'accept-encoding': 'zstd;q=0.4, br;q=0.9, gzip;q=0.5' } }),
      new Response(payload, { headers: { 'content-type': 'text/plain' } }),
    )
    expect(brRes.headers.get('content-encoding')).toBe('br')

    // Respects zstd;q=0 exclusion
    const gzipRes = await applyCompression(
      new Request('http://localhost/data', { headers: { 'accept-encoding': 'zstd;q=0, gzip;q=1' } }),
      new Response(payload, { headers: { 'content-type': 'text/plain' } }),
    )
    expect(gzipRes.headers.get('content-encoding')).toBe('gzip')
  })

  test('allows image/svg+xml and skips font/woff2, font/woff, application/zstd, application/wasm, application/pdf', async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg">${'<rect width="10" height="10"/>'.repeat(80)}</svg>`
    const svgRes = await applyCompression(
      new Request('http://localhost/icon.svg', { headers: { 'accept-encoding': 'gzip' } }),
      new Response(svg, { headers: { 'content-type': 'image/svg+xml; charset=utf-8' } }),
    )
    expect(svgRes.headers.get('content-encoding')).toBe('gzip')
    expect(new TextDecoder().decode(Bun.gunzipSync(await svgRes.bytes()))).toBe(svg)

    for (const ct of ['font/woff2', 'font/woff', 'application/zstd', 'application/wasm', 'application/pdf']) {
      const original = new Response(payload, { headers: { 'content-type': ct } })
      const skipped = await applyCompression(
        new Request('http://localhost/asset', { headers: { 'accept-encoding': 'zstd, br, gzip' } }),
        original,
      )
      expect(skipped.headers.get('content-encoding'), `expected ${ct} to skip compression`).toBeNull()
      expect(skipped).toBe(original)
    }
  })

  test('streams chunked bodies exceeding maxCompressBytes without buffering the entire stream', async () => {
    let producedChunks = 0
    const totalChunks = 10
    const chunkSize = 1024 // 10 chunks = 10 KB, cap at 4 KB
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (producedChunks >= totalChunks) {
          controller.close()
          return
        }
        const byte = 65 + (producedChunks % 26) // 'A', 'B', ...
        producedChunks++
        controller.enqueue(new Uint8Array(chunkSize).fill(byte))
      },
    })

    const res = await applyCompression(
      new Request('http://localhost/stream', { headers: { 'accept-encoding': 'gzip' } }),
      new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } }),
      undefined,
      { maxCompressBytes: 4096 },
    )

    // Must have stopped buffering right after crossing 4096 bytes (5 chunks) rather than pulling all 10!
    expect(producedChunks).toBeLessThan(totalChunks)
    expect(res.headers.get('content-encoding')).toBeNull()

    // Consuming the returned passthrough stream yields every single byte intact
    const full = await res.bytes()
    expect(full.byteLength).toBe(totalChunks * chunkSize)
    expect(full[0]).toBe(65) // 'A'
    expect(full[chunkSize]).toBe(66) // 'B'
    expect(full[(totalChunks - 1) * chunkSize]).toBe(65 + ((totalChunks - 1) % 26))
  })
})

describe('HTTP 103 Early Hints', () => {
  test('formatEarlyHintsLinks builds RFC 8288 Link headers and rejects header injection', () => {
    const links = formatEarlyHintsLinks([
      { href: '/assets/app.css', as: 'style', fetchpriority: 'high' },
      { href: '/assets/inter.woff2', as: 'font', type: 'font/woff2', crossorigin: true },
      { href: 'https://cdn.example.com', rel: 'preconnect', crossorigin: 'anonymous' },
      { href: '/hero.webp', as: 'image', media: '(min-width: 768px)', nopush: true },
    ])

    expect(links).toEqual([
      '</assets/app.css>; rel=preload; as=style; fetchpriority=high',
      '</assets/inter.woff2>; rel=preload; as=font; type="font/woff2"; crossorigin',
      '<https://cdn.example.com>; rel=preconnect; crossorigin=anonymous',
      '</hero.webp>; rel=preload; as=image; media="(min-width: 768px)"; nopush',
    ])

    expect(() => formatEarlyHintsLinks({ href: '/ok\r\nX-Injected: 1', as: 'style' })).toThrow()
    expect(() => formatEarlyHintsLinks({ href: '/bad>href', as: 'style' })).toThrow()
    expect(() => formatEarlyHintsLinks({ href: '', as: 'style' })).toThrow()
  })

  test('createEarlyHintsResponse and response.earlyHints return status 103 Response with Link headers', () => {
    const hintRes = createEarlyHintsResponse([
      { href: '/app.css', as: 'style' },
      { href: '/app.js', as: 'script' },
    ])
    expect(hintRes).toBeInstanceOf(Response)
    expect(hintRes).toBeInstanceOf(EarlyHintsResponse)
    expect(hintRes.status).toBe(103)
    expect(hintRes.statusText).toBe('Early Hints')
    expect(hintRes.ok).toBe(false)
    expect(hintRes.links).toEqual([
      '</app.css>; rel=preload; as=style',
      '</app.js>; rel=preload; as=script',
    ])
    expect(hintRes.headers.get('link')).toContain('</app.css>; rel=preload; as=style')
    expect(hintRes.headers.get('link')).toContain('</app.js>; rel=preload; as=script')

    const viaFactory = response.earlyHints({ href: '/main.css', as: 'style' })
    expect(viaFactory.status).toBe(103)
    expect(viaFactory.headers.get('link')).toBe('</main.css>; rel=preload; as=style')
  })

  test('withPreloadHints and response.earlyHints(hints, target) attach Link headers to final responses', async () => {
    const html = new Response('<html></html>', { headers: { 'content-type': 'text/html' } })
    const hinted = withPreloadHints(html, [
      { href: '/app.css', as: 'style' },
      { href: '/font.woff2', as: 'font', crossorigin: true },
    ])
    expect(hinted.status).toBe(200)
    expect(hinted.headers.get('link')).toContain('</app.css>; rel=preload; as=style')
    expect(hinted.headers.get('link')).toContain('</font.woff2>; rel=preload; as=font; crossorigin')

    const viaFactory = response.earlyHints(
      { href: '/chunk.js', rel: 'modulepreload' },
      new Response('ok', { status: 200 }),
    )
    expect(viaFactory.status).toBe(200)
    expect(viaFactory.headers.get('link')).toBe('</chunk.js>; rel=modulepreload')
    expect(await viaFactory.text()).toBe('ok')
  })
})

describe('RateLimiter cache bounded cap', () => {
  test('limiterCache never grows beyond MAX_LIMITER_CACHE when called with many distinct windows/limits', async () => {
    resetRateLimiters()
    expect(getLimiterCacheSize()).toBe(0)

    const totalDistinct = MAX_LIMITER_CACHE + 25
    for (let i = 1; i <= totalDistinct; i++) {
      await rateLimit('bounded-test', 100, { identity: 'user-1' }).over(i)
    }

    expect(getLimiterCacheSize()).toBe(MAX_LIMITER_CACHE)
  })
})
