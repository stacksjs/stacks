import { afterEach, describe, expect, it } from 'bun:test'
import {
  createHttpTransferObservation,
  fetchWithBudget,
  Http,
  HttpRequest,
  HttpResponse,
  matchUrlPattern,
  retryAfterMilliseconds,
} from '../src'

afterEach(() => {
  Http.restore()
})

describe('@stacksjs/http — security & protocol hardening', () => {
  it('prevents ReDoS in matchUrlPattern on pathological multi-wildcard patterns', () => {
    const started = performance.now()
    const evilPattern = `${'*a'.repeat(30)}*x`
    const evilInput = `https://example.com/${'a'.repeat(60)}`
    expect(matchUrlPattern(evilPattern, evilInput)).toBe(false)
    expect(matchUrlPattern('***api.example.com/***', 'https://api.example.com/v1/users')).toBe(true)
    expect(matchUrlPattern('API.EXAMPLE.COM/v1/*', 'https://api.example.com/v1/items')).toBe(true)
    expect(performance.now() - started).toBeLessThan(50)
  })

  it('prevents prototype chain leakage in HttpResponse.json() and handles 204/205/304/empty/non-JSON bodies', () => {
    const res = Http.response({ user: { name: 'Ada' } }, 200)
    expect(res.json('user.name')).toBe('Ada')
    expect(res.json('constructor')).toBeUndefined()
    expect(res.json('__proto__')).toBeUndefined()
    expect(res.json('toString', 'safe')).toBe('safe')
    expect(res.json('user.constructor', 'blocked')).toBe('blocked')
    expect(res.json('user.hasOwnProperty', 'blocked')).toBe('blocked')

    // Empty & 204/205/304 responses
    for (const status of [204, 205, 304]) {
      const empty = HttpResponse.create(null, status, { 'X-Custom': 'yes' })
      expect(empty.json()).toBeNull()
      expect(empty.json(undefined, { fallback: true })).toEqual({ fallback: true })
      const fetchRes = empty.toFetchResponse()
      expect(fetchRes.status).toBe(status)
      expect(fetchRes.headers.get('x-custom')).toBe('yes')
    }

    // Non-JSON HTML body throws SyntaxError on json()
    const htmlRes = Http.response('<html>502 Bad Gateway</html>', 502, { 'Content-Type': 'text/html' })
    expect(() => htmlRes.json()).toThrow(SyntaxError)
    expect(htmlRes.body()).toBe('<html>502 Bad Gateway</html>')
  })

  it('refuses redirects to non-http/https schemes (file:, data:, javascript:) and preserves method on 308', async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === '/redir-data') {
          return new Response(null, { status: 302, headers: { Location: 'data:text/plain,pwned' } })
        }
        if (url.pathname === '/redir-file') {
          return new Response(null, { status: 302, headers: { Location: 'file:///etc/passwd' } })
        }
        if (url.pathname === '/redir-308') {
          return new Response(null, { status: 308, headers: { Location: '/target-308' } })
        }
        if (url.pathname === '/target-308') {
          return Response.json({ method: req.method, body: await req.text() })
        }
        return new Response('ok', { status: 200 })
      },
    })

    const base = `http://127.0.0.1:${server.port}`
    try {
      await expect(Http.get(`${base}/redir-data`)).rejects.toThrow(/unsupported scheme: data:/i)
      await expect(Http.get(`${base}/redir-file`)).rejects.toThrow(/unsupported scheme: file:/i)

      const res308 = await Http.post(`${base}/redir-308`, { preserved: 1 })
      expect(res308.ok()).toBe(true)
      expect(res308.json()).toEqual({ method: 'POST', body: '{"preserved":1}' })
    }
    finally {
      server.stop(true)
    }
  })

  it('preserves header case-insensitivity across middleware, attach(), and response lookup', async () => {
    let capturedReq: HttpRequest | undefined
    Http.fake((req) => {
      capturedReq = req
      return Http.response({ ok: true }, 200, { 'X-RateLimit-Remaining': '42' })
    })

    const res = await Http.withHeaders({ 'X-Trace-Id': '111' })
      .withRequestMiddleware((ctx) => {
        ctx.headers['Content-Type'] = 'application/vnd.api+json'
        ctx.headers['X-Trace-Id'] = '222'
      })
      .post('https://api.example.test/items', { a: 1 })

    expect(capturedReq?.header('content-type')).toBe('application/vnd.api+json')
    expect(capturedReq?.header('CONTENT-TYPE')).toBe('application/vnd.api+json')
    expect(capturedReq?.header('x-trace-id')).toBe('222')
    expect(capturedReq?.isJson()).toBe(true)
    expect(res.header('x-ratelimit-remaining')).toBe('42')
    expect(res.header('X-RATELIMIT-REMAINING')).toBe('42')

    // Case-insensitive Content-Type on multipart attachment
    let capturedForm: FormData | undefined
    Http.restore()
    Http.fake((req) => {
      capturedForm = req.body() as FormData
      return Http.response({ uploaded: true })
    })
    await Http.attach('avatar', new Uint8Array([1, 2, 3]), 'pic.png', { 'content-type': 'image/png' })
      .post('https://upload.example.test/files')
    const file = capturedForm?.get('avatar')
    expect(file).toBeInstanceOf(Blob)
    expect((file as Blob).type).toBe('image/png')
  })

  it('encodes array/unicode/null query parameters cleanly and extracts relative URL query params', async () => {
    let seenUrl = ''
    Http.fake((req) => {
      seenUrl = req.url()
      return Http.response({ ok: true })
    })

    await Http.withQueryParameters({
      tag: ['a&b', 'c=d', null, undefined],
      q: 'café 100%',
      skipNull: null,
      skipUndef: undefined,
    }).get('https://search.example.test/items')

    const parsed = new URL(seenUrl)
    expect(parsed.searchParams.getAll('tag')).toEqual(['a&b', 'c=d'])
    expect(parsed.searchParams.get('q')).toBe('café 100%')
    expect(parsed.searchParams.has('skipNull')).toBe(false)
    expect(parsed.searchParams.has('skipUndef')).toBe(false)

    // Relative URL in HttpRequest still parses query params into data()
    const relReq = new HttpRequest({ url: '/items?page=3&sort=desc', method: 'GET', headers: {} })
    expect(relReq.data()).toEqual({ page: '3', sort: 'desc' })
  })

  it('validates timeout/retry bounds, honors Retry-After parsing edge cases, and handles NaN sleep callbacks safely', async () => {
    expect(() => Http.timeout(3_000_000)).toThrow(RangeError)
    expect(() => Http.connectTimeout(3_000_000)).toThrow(RangeError)
    expect(() => Http.retry(2, -10)).toThrow(RangeError)
    expect(() => Http.retry(2, Number.NaN)).toThrow(RangeError)
    expect(() => Http.retry(2, Number.POSITIVE_INFINITY)).toThrow(RangeError)

    // Retry-After edge cases
    expect(retryAfterMilliseconds('0')).toBe(0)
    expect(retryAfterMilliseconds('1.5')).toBe(1500)
    expect(retryAfterMilliseconds('-5')).toBeNull()
    expect(retryAfterMilliseconds('99999999999999999999')).toBeNull()
    expect(retryAfterMilliseconds('Wed, 21 Oct 2015 07:28:00 UTC')).toBeNull()
    const fixedNow = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT')
    expect(retryAfterMilliseconds('Wed, 21 Oct 2026 07:28:05 GMT', fixedNow)).toBe(5000)
    expect(retryAfterMilliseconds('Wed, 21 Oct 2026 07:27:00 GMT', fixedNow)).toBe(0)

    // Custom sleep callback returning NaN or negative must not stall retry loop
    Http.fakeSequence('https://retry.example.test/*')
      .push({ err: 'busy' }, 503)
      .push({ ok: true }, 200)
    const res = await Http.retry(2, () => Number.NaN).get('https://retry.example.test/job')
    expect(res.ok()).toBe(true)
    expect(res.json('ok')).toBe(true)
  })

  it('aborts fetchWithBudget cleanly on pre-aborted signal, mid-retry abort, and refuses retrying non-replayable streams', async () => {
    const aborted = new AbortController()
    aborted.abort(new Error('caller cancelled'))
    await expect(fetchWithBudget('http://127.0.0.1:1/never', { signal: aborted.signal })).rejects.toThrow('caller cancelled')

    let hits = 0
    const server = Bun.serve({
      port: 0,
      fetch() {
        hits++
        return new Response('busy', { status: 503, headers: { 'Retry-After': '10' } })
      },
    })
    const url = `http://127.0.0.1:${server.port}/slow-retry`
    try {
      // Streaming body is non-replayable -> returns 503 after 1 attempt despite retry: 3
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('chunk'))
          c.close()
        },
      })
      const streamRes = await fetchWithBudget(url, { method: 'POST', body: stream, retry: 3, timeoutMs: 1000 })
      expect(streamRes.status).toBe(503)
      expect(hits).toBe(1)

      // Mid-retry abort cancels the Retry-After sleep promptly
      const ac = new AbortController()
      setTimeout(() => ac.abort(new Error('stop waiting')), 40)
      const started = performance.now()
      await expect(fetchWithBudget(url, { retry: 2, timeoutMs: 5000, signal: ac.signal })).rejects.toThrow('stop waiting')
      expect(performance.now() - started).toBeLessThan(500)
    }
    finally {
      server.stop(true)
    }
  })

  it('hardens createHttpTransferObservation against invalid origins, bad chunks, unknown reasons, and double finish', () => {
    const obs = createHttpTransferObservation()
    // Valid attempt + response
    obs.observer.onAttempt?.({ attempt: 1, requestedOrigin: 'https://api.example.com', originOmitted: null })
    obs.observer.onResponse?.({ attempt: 1, responseOrigin: 'https://api.example.com', originOmitted: null, status: 200, contentLength: 100 })
    obs.received(50)
    obs.received(50)

    // Invalid observations flag invalidObservation without throwing
    obs.observer.onAttempt?.({ attempt: 0, requestedOrigin: 'https://api.example.com', originOmitted: null })
    obs.observer.onResponse?.({ attempt: 1, responseOrigin: 'ftp://evil.test', originOmitted: null, status: 200, contentLength: null })
    obs.received(0)
    obs.received(-5)

    const report1 = obs.finish('bogus-reason' as unknown as 'complete')
    expect(report1.reason).toBe('unknown')
    expect(report1.invalidObservation).toBe(true)
    expect(report1.bytesReceived).toBe(100)
    expect(report1.chunksReceived).toBe(2)

    // Post-finish calls are ignored and finish() is idempotent
    obs.received(999)
    const report2 = obs.finish('complete')
    expect(report2).toBe(report1)
    expect(report2.bytesReceived).toBe(100)
  })
})
