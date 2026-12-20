import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  back,
  createConvertEmptyStringsToNullMiddleware,
  createIdempotencyMiddleware,
  createSetCacheHeadersMiddleware,
  createStacksRouter,
  createTrimStringsMiddleware,
  createTrustHostsMiddleware,
  createTrustProxiesMiddleware,
  enhanceRequest,
  FLASH_DATA_COOKIE,
  FLASH_ERRORS_COOKIE,
  FLASH_INPUT_COOKIE,
  INTENDED_URL_COOKIE,
  redirect,
  RedirectResponse,
  registerPeerSource,
  response,
  runWithRequest,
  signUrl,
} from '../src'

const tempDirs: string[] = []
const prevAppKey = process.env.APP_KEY

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
  if (prevAppKey === undefined)
    delete process.env.APP_KEY
  else
    process.env.APP_KEY = prevAppKey
})

describe('Response & Redirect upgrades', () => {
  it('supports response.stream(), response.streamJson(), response.sse(), and backpressure-safe response.streamDownload()', async () => {
    const streamed = response.stream(async function* () {
      yield 'hello '
      yield new TextEncoder().encode('world')
    }, { contentType: 'text/plain' })
    expect(await streamed.text()).toBe('hello world')

    const streamedJson = response.streamJson({
      status: 'ok',
      items: async function* () {
        yield { id: 1 }
        yield { id: 2 }
      },
    })
    expect(streamedJson.headers.get('content-type')).toContain('application/json')
    expect(await streamedJson.json()).toEqual({
      status: 'ok',
      items: [{ id: 1 }, { id: 2 }],
    })

    const sseRes = response.sse(async function* () {
      yield { id: 1, event: 'update', data: { count: 1 } }
      yield 'line1\nline2'
    })
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
    const sseText = await sseRes.text()
    expect(sseText).toContain('id: 1\nevent: update\ndata: {"count":1}\n\n')
    expect(sseText).toContain('data: line1\ndata: line2\n\n')

    const dl = response.streamDownload(
      async function* () { yield 'col1,col2\n1,2\n' },
      'résumé "2026".csv',
      { 'Content-Type': 'text/csv', 'Transfer-Encoding': 'chunked' },
    )
    expect(dl.headers.get('transfer-encoding')).toBeNull() // HTTP/2 safe
    const disp = dl.headers.get('content-disposition') ?? ''
    expect(disp).toContain('attachment;')
    expect(disp).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9%20%222026%22.csv")
    expect(await dl.text()).toBe('col1,col2\n1,2\n')
  })

  it('supports response.file() & response.download() with Range, ETag/Last-Modified 304, and deleteFileAfterSend', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-file-resp-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'sample.txt')
    writeFileSync(filePath, '0123456789abcdef')

    // Full download
    const full = await response.download(filePath, 'report café.txt', {
      request: new Request('http://localhost/download'),
    })
    expect(full.status).toBe(200)
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    expect(full.headers.get('etag')).toBeTruthy()
    expect(full.headers.get('last-modified')).toBeTruthy()
    expect(full.headers.get('content-disposition')).toContain("filename*=UTF-8''report%20caf%C3%A9.txt")
    expect(await full.text()).toBe('0123456789abcdef')

    // Conditional 304 via If-None-Match
    const etag = full.headers.get('etag')!
    const notModEtag = await response.file(filePath, {
      request: new Request('http://localhost/file', { headers: { 'If-None-Match': etag } }),
    })
    expect(notModEtag.status).toBe(304)

    // Conditional 304 via If-Modified-Since
    const notModDate = await response.file(filePath, {
      request: new Request('http://localhost/file', {
        headers: { 'If-Modified-Since': new Date(Date.now() + 60_000).toUTCString() },
      }),
    })
    expect(notModDate.status).toBe(304)

    // 206 Partial Content
    const partial = await response.file(filePath, {
      request: new Request('http://localhost/file', { headers: { Range: 'bytes=4-9' } }),
    })
    expect(partial.status).toBe(206)
    expect(partial.headers.get('content-range')).toBe('bytes 4-9/16')
    expect(partial.headers.get('content-length')).toBe('6')
    expect(await partial.text()).toBe('456789')

    // 416 Range Not Satisfiable
    const invalidRange = await response.file(filePath, {
      request: new Request('http://localhost/file', { headers: { Range: 'bytes=100-200' } }),
    })
    expect(invalidRange.status).toBe(416)
    expect(invalidRange.headers.get('content-range')).toBe('bytes */16')

    // deleteFileAfterSend removes file once stream finishes
    const ephemeralPath = join(dir, 'temp-export.txt')
    writeFileSync(ephemeralPath, 'temporary-data')
    const delRes = await response.download(ephemeralPath, 'temp.txt', {
      deleteFileAfterSend: true,
      request: new Request('http://localhost/dl'),
    })
    expect(await delRes.text()).toBe('temporary-data')
    // Allow microtask cleanup
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(existsSync(ephemeralPath)).toBe(false)
  })

  it('supports fluent RedirectResponse and open-redirect-safe back()', () => {
    const router = createStacksRouter({ csrf: false })
    router.get('/dashboard', () => 'ok').name('dash.home')

    const r = redirect('/login', 303)
      .with('status', 'Signed out')
      .withInput({ email: 'ada@example.com', password: 'secret' })
      .withErrors({ email: 'Invalid' }, 'login')
      .withFragment('form')

    expect(r).toBeInstanceOf(Response)
    expect(r).toBeInstanceOf(RedirectResponse)
    expect(r.status).toBe(303)
    expect(r.headers.get('Location')).toBe('/login#form')

    const cookies = r.headers.getSetCookie()
    expect(cookies.some(c => c.startsWith(`${FLASH_DATA_COOKIE}=`) && c.includes('Signed%20out'))).toBe(true)
    const inputCookie = cookies.find(c => c.startsWith(`${FLASH_INPUT_COOKIE}=`)) ?? ''
    expect(inputCookie).toContain('ada%40example.com')
    expect(inputCookie).not.toContain('secret') // password stripped
    expect(cookies.some(c => c.startsWith(`${FLASH_ERRORS_COOKIE}=`) && c.includes('login'))).toBe(true)

    // .route() resolves named route
    const rRoute = response.redirect().route('dash.home')
    expect(rRoute.headers.get('Location')).toContain('/dashboard')

    // .intended() honors same-origin intended cookie and blocks external
    const sameOriginReq = enhanceRequest(new Request('https://app.test/login', {
      headers: { Cookie: `${INTENDED_URL_COOKIE}=${encodeURIComponent('/billing/invoices')}` },
    }) as any)
    const rIntended = runWithRequest(sameOriginReq, () => redirect().intended('/home'))
    expect(rIntended.headers.get('Location')).toBe('/billing/invoices')

    const evilIntendedReq = enhanceRequest(new Request('https://app.test/login', {
      headers: { Cookie: `${INTENDED_URL_COOKIE}=${encodeURIComponent('https://evil.com/phish')}` },
    }) as any)
    const rSafeIntended = runWithRequest(evilIntendedReq, () => redirect().intended('/home'))
    expect(rSafeIntended.headers.get('Location')).toBe('/home')

    // back() reads ambient request & enforces same-origin on Referer
    const goodRefererReq = enhanceRequest(new Request('https://app.test/submit', {
      headers: { Referer: 'https://app.test/settings?tab=profile' },
    }) as any)
    const bGood = runWithRequest(goodRefererReq, () => back('/fallback'))
    expect(bGood.headers.get('Location')).toBe('https://app.test/settings?tab=profile')

    const evilRefererReq = enhanceRequest(new Request('https://app.test/submit', {
      headers: { Referer: 'https://evil.com/steal' },
    }) as any)
    const bEvil = runWithRequest(evilRefererReq, () => response.back('/fallback'))
    expect(bEvil.headers.get('Location')).toBe('/fallback')

    const protoRelReq = enhanceRequest(new Request('https://app.test/submit', {
      headers: { Referer: '//evil.com/steal' },
    }) as any)
    const bProto = runWithRequest(protoRelReq, () => back('/fallback'))
    expect(bProto.headers.get('Location')).toBe('/fallback')
  })
})

describe('Request fixes, new helpers, body limits & route timeouts', () => {
  it('supports fixed boolean(), formatted date(), flashInput() -> old() across redirect, and new request helpers', async () => {
    process.env.APP_KEY = 'super-secret-signing-key-for-tests-123456'
    const router = createStacksRouter({ csrf: false })

    router.post('/form', (req) => {
      req.flashInputExcept(['password'])
      return redirect('/form')
    }).name('form.submit')

    router.get('/form', (req) => {
      return {
        oldEmail: req.old('email'),
        oldPassword: req.old('password', null),
        isForm: req.is('form', 'admin/*'),
        routeIsForm: req.routeIs('form.*'),
        withQuery: req.fullUrlWithQuery({ page: 2 }),
        withoutQuery: req.fullUrlWithoutQuery('drop'),
      }
    }).name('form.show')

    const submitRes = await router.handleRequest(new Request('http://localhost/form', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'chris@stacksjs.com', password: 'pw' }),
    }))
    expect(submitRes.status).toBe(302)
    const setCookie = submitRes.headers.getSetCookie().find(c => c.startsWith(`${FLASH_INPUT_COOKIE}=`))
    expect(setCookie).toBeTruthy()
    const cookiePair = setCookie!.split(';')[0]!

    const followUp = await router.handleRequest(new Request('http://localhost/form?keep=1&drop=2', {
      headers: { Cookie: cookiePair },
    }))
    const data = await followUp.json() as Record<string, unknown>
    expect(data.oldEmail).toBe('chris@stacksjs.com')
    expect(data.oldPassword).toBeNull()
    expect(data.isForm).toBe(true)
    expect(data.routeIsForm).toBe(true)
    expect(data.withQuery).toBe('http://localhost/form?keep=1&drop=2&page=2')
    expect(data.withoutQuery).toBe('http://localhost/form?keep=1')

    // Request unit helpers
    const signed = signUrl('https://app.test/verify?a=1', { ttl: 300 })
    const req = enhanceRequest(new Request(signed, {
      headers: {
        'Accept': 'application/json, text/html;q=0.8',
        'X-Requested-With': 'XMLHttpRequest',
      },
    }) as any)
    req.jsonBody = {
      b1: 'on',
      b2: 'YES',
      b3: 'off',
      b4: 'No',
      d1: '2026-04-15',
      d2: '25/12/2026',
      d3: '07/04/2026',
      dBad: '2026-02-31',
      empty: '',
      present: 'hi',
    }

    expect(req.boolean!('b1')).toBe(true)
    expect(req.boolean!('b2')).toBe(true)
    expect(req.boolean!('b3')).toBe(false)
    expect(req.boolean!('b4')).toBe(false)
    expect(req.date!('d1', 'YYYY-MM-DD')?.toISOString().slice(0, 10)).toBe('2026-04-15')
    expect(req.date!('d2', 'DD/MM/YYYY')?.toISOString().slice(0, 10)).toBe('2026-12-25')
    expect(req.date!('d3', 'MM/DD/YYYY')?.toISOString().slice(0, 10)).toBe('2026-07-04')
    expect(req.date!('dBad', 'YYYY-MM-DD')).toBeNull()

    req.mergeIfMissing!({ present: 'overwrite-ignored', added: 'new-val' })
    expect(req.input!('present')).toBe('hi')
    expect(req.input!('added')).toBe('new-val')

    let missingHit = false
    req.whenMissing!('notHere', () => { missingHit = true })
    expect(missingHit).toBe(true)
    expect(req.isNotFilled!('empty')).toBe(true)
    expect(req.anyFilled!(['empty', 'present'])).toBe(true)
    expect(req.ajax!()).toBe(true)
    expect(req.wantsJson!()).toBe(true)
    expect(req.expectsJson!()).toBe(true)
    expect(req.accepts!('json')).toBe(true)
    expect(req.accepts!('application/xml')).toBe(false)
    expect(req.hasValidSignature!()).toBe(true)
  })

  it('enforces per-route .maxBodySize() (413), malformed JSON/multipart (400), and .timeout() (504)', async () => {
    const router = createStacksRouter({ csrf: false })

    router.post('/small', req => ({ ok: true, body: req.all() })).maxBodySize(32)
    router.get('/slow', async () => {
      await new Promise(resolve => setTimeout(resolve, 120))
      return { done: true }
    }).timeout(30)

    // Oversized JSON -> 413
    const tooBig = await router.handleRequest(new Request('http://localhost/small', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: 'x'.repeat(100) }),
    }))
    expect(tooBig.status).toBe(413)

    // Malformed JSON -> 400
    const badJson = await router.handleRequest(new Request('http://localhost/small', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"broken":',
    }))
    expect(badJson.status).toBe(400)

    // Malformed multipart -> 400
    const badMulti = await router.handleRequest(new Request('http://localhost/small', {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/form-data' }, // missing boundary
      body: 'not-multipart',
    }))
    expect(badMulti.status).toBe(400)

    // Slow route exceeds .timeout(30) -> 504
    const timedOut = await router.handleRequest(new Request('http://localhost/slow', {
      headers: { Accept: 'application/json' },
    }))
    expect(timedOut.status).toBe(504)
  })
})

describe('Built-in HTTP middleware factories', () => {
  it('trims strings (skipping passwords & except) and converts empty strings to null', async () => {
    const trim = createTrimStringsMiddleware({ except: ['raw'] })
    const nullify = createConvertEmptyStringsToNullMiddleware({ except: ['keepEmpty'] })

    const req = enhanceRequest(new Request('http://localhost/test?q=%20hello%20&empty=') as any)
    req.jsonBody = {
      name: '  Ada  ',
      password: '  secret  ',
      raw: '  keep  ',
      bio: '   ',
      keepEmpty: '',
    }

    await trim(req, async () => {
      return await nullify(req, async () => Response.json(req.all()))
    })

    expect(req.jsonBody).toEqual({
      name: 'Ada',
      password: '  secret  ',
      raw: '  keep  ',
      bio: null,
      keepEmpty: '',
    })
    expect((req.query as Record<string, unknown>).q).toBe('hello')
    expect((req.query as Record<string, unknown>).empty).toBeNull()
  })

  it('trusts forwarded proxy headers ONLY when peer IP matches proxies list/CIDR', async () => {
    const mw = createTrustProxiesMiddleware({ proxies: ['10.0.0.0/8'] })

    const peerIps = new WeakMap<Request, { address: string, port: number }>()
    registerPeerSource({ requestIP: req => peerIps.get(req) ?? null })

    const trustedReq = enhanceRequest(new Request('http://internal/test', {
      headers: {
        'X-Forwarded-For': '203.0.113.9, 10.0.0.5',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'public.example.com',
        'X-Forwarded-Port': '443',
      },
    }) as any)
    peerIps.set(trustedReq as unknown as Request, { address: '10.1.2.3', port: 54321 })
    await mw(trustedReq, async () => new Response('ok'))
    expect(trustedReq._trustedProxy).toBe(true)
    expect(trustedReq._trustedClientIp).toBe('203.0.113.9')
    expect(trustedReq._forwardedProto).toBe('https')
    expect(trustedReq._forwardedHost).toBe('public.example.com')
    expect(trustedReq._forwardedPort).toBe(443)

    const untrustedReq = enhanceRequest(new Request('http://internal/test', {
      headers: {
        'X-Forwarded-For': '1.2.3.4',
        'X-Forwarded-Proto': 'https',
      },
    }) as any)
    peerIps.set(untrustedReq as unknown as Request, { address: '198.51.100.22', port: 12345 })
    await mw(untrustedReq, async () => new Response('ok'))
    expect(untrustedReq._trustedProxy).toBe(false)
    expect(untrustedReq._trustedClientIp).toBe('198.51.100.22')
    expect(untrustedReq._forwardedProto).toBeUndefined()
  })

  it('validates Host header in createTrustHostsMiddleware', async () => {
    const mw = createTrustHostsMiddleware({ hosts: ['example.com', '*.example.com', /^api-\d+\.internal$/] })

    const ok1 = await mw(enhanceRequest(new Request('http://app.example.com/x', { headers: { Host: 'app.example.com:8080' } }) as any), async () => new Response('ok'))
    expect(ok1?.status).toBe(200)

    const ok2 = await mw(enhanceRequest(new Request('http://api-42.internal/x', { headers: { Host: 'api-42.internal' } }) as any), async () => new Response('ok'))
    expect(ok2?.status).toBe(200)

    const bad = await mw(enhanceRequest(new Request('http://evil.org/x', { headers: { Host: 'evil.org' } }) as any), async () => new Response('ok'))
    expect(bad?.status).toBe(400)
  })

  it('handles Cache-Control, ETag, 304, and 412 in createSetCacheHeadersMiddleware', async () => {
    const mw = createSetCacheHeadersMiddleware({ public: true, maxAge: 120, etag: true })
    const lastMod = new Date('2026-01-01T00:00:00Z').toUTCString()
    const handler = async () => new Response(JSON.stringify({ v: 1 }), {
      headers: { 'Content-Type': 'application/json', 'Last-Modified': lastMod },
    })

    const first = await mw(enhanceRequest(new Request('http://localhost/data') as any), handler)
    expect(first?.status).toBe(200)
    expect(first?.headers.get('cache-control')).toContain('public')
    expect(first?.headers.get('cache-control')).toContain('max-age=120')
    const etag = first?.headers.get('etag')
    expect(etag).toBeTruthy()

    const cached304 = await mw(
      enhanceRequest(new Request('http://localhost/data', { headers: { 'If-None-Match': etag! } }) as any),
      handler,
    )
    expect(cached304?.status).toBe(304)

    const precond412 = await mw(
      enhanceRequest(new Request('http://localhost/data', { headers: { 'If-Match': '"different-tag"' } }) as any),
      handler,
    )
    expect(precond412?.status).toBe(412)
  })

  it('enforces RFC Idempotency-Key semantics (replay, 422 fingerprint mismatch, 409 in-flight)', async () => {
    const mw = createIdempotencyMiddleware({ ttlSeconds: 60 })
    let invocations = 0

    // 1. First request executes and caches response
    const req1 = enhanceRequest(new Request('http://localhost/charges', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'key-1' },
      body: JSON.stringify({ amount: 500 }),
    }) as any)
    const res1 = await mw(req1, async () => {
      invocations++
      return Response.json({ id: 'ch_1', amount: 500 }, { status: 201 })
    })
    expect(res1?.status).toBe(201)
    expect(res1?.headers.get('idempotency-replayed')).toBeNull()
    expect(await res1?.json()).toEqual({ id: 'ch_1', amount: 500 })
    expect(invocations).toBe(1)

    // 2. Identical retry replays cached response with Idempotency-Replayed: true
    const req2 = enhanceRequest(new Request('http://localhost/charges', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'key-1' },
      body: JSON.stringify({ amount: 500 }),
    }) as any)
    const res2 = await mw(req2, async () => {
      invocations++
      return Response.json({ id: 'ch_2' }, { status: 201 })
    })
    expect(res2?.status).toBe(201)
    expect(res2?.headers.get('idempotency-replayed')).toBe('true')
    expect(await res2?.json()).toEqual({ id: 'ch_1', amount: 500 })
    expect(invocations).toBe(1)

    // 3. Same key with DIFFERENT payload -> 422 Unprocessable Entity
    const reqMismatch = enhanceRequest(new Request('http://localhost/charges', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'key-1' },
      body: JSON.stringify({ amount: 999 }),
    }) as any)
    const resMismatch = await mw(reqMismatch, async () => Response.json({ shouldNotRun: true }))
    expect(resMismatch?.status).toBe(422)

    // 4. Concurrent in-flight duplicate -> 409 Conflict
    let finishFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { finishFirst = resolve })
    const inFlight1 = enhanceRequest(new Request('http://localhost/charges', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'key-concurrent' },
      body: JSON.stringify({ amount: 100 }),
    }) as any)
    const inFlight2 = enhanceRequest(new Request('http://localhost/charges', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'key-concurrent' },
      body: JSON.stringify({ amount: 100 }),
    }) as any)

    const p1 = mw(inFlight1, async () => {
      await firstGate
      return Response.json({ ok: true }, { status: 201 })
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    const res409 = await mw(inFlight2, async () => Response.json({ duplicate: true }))
    expect(res409?.status).toBe(409)

    finishFirst()
    const resFirst = await p1
    expect(resFirst?.status).toBe(201)
  })
})

describe('file validators', () => {
  function fixture(): string {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-validators-'))
    tempDirs.push(dir)
    const path = join(dir, 'version.txt')
    writeFileSync(path, 'current')
    return path
  }

  it('ignores a Range on HEAD and reports the full file length', async () => {
    const res = await response.file(fixture(), {
      request: new Request('http://localhost/file', { method: 'HEAD', headers: { Range: 'bytes=2-' } }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe('7')
    expect(res.headers.has('content-range')).toBe(false)
    expect(res.body).toBeNull()
  })

  it('revalidates against overridden file response headers', async () => {
    const path = fixture()
    const lastModified = 'Sun, 06 Nov 1994 08:49:37 GMT'
    for (const [name, value] of Object.entries({ 'If-None-Match': 'W/"v2"', 'If-Modified-Since': lastModified })) {
      const res = await response.file(path, {
        headers: { 'ETag': '"v2"', 'Last-Modified': lastModified },
        request: new Request('http://localhost/file', { headers: { [name]: value } }),
      })
      expect(res.status).toBe(304)
      expect(res.body).toBeNull()
    }
  })

  it('resumes a download only when If-Range matches the current strong tag or date', async () => {
    const path = fixture()
    const lastModified = 'Sun, 06 Nov 1994 08:49:37 GMT'
    async function resume(validator: string) {
      return response.file(path, {
        headers: { 'ETag': '"v2"', 'Last-Modified': lastModified },
        request: new Request('http://localhost/file', { headers: { 'Range': 'bytes=3-', 'If-Range': validator } }),
      })
    }
    for (const validator of ['"v1"', 'W/"v2"', 'Sun, 06 Nov 1994 08:49:38 GMT']) {
      const full = await resume(validator)
      expect(full.status).toBe(200)
      expect(full.headers.has('content-range')).toBe(false)
      expect(await full.text()).toBe('current')
    }
    for (const validator of ['"v2"', lastModified]) {
      const partial = await resume(validator)
      expect(partial.status).toBe(206)
      expect(await partial.text()).toBe('rent')
    }
  })
})

it('keeps streamed JSON valid when a value has no JSON representation', async () => {
  const streamed = response.streamJson({
    ignored: () => undefined,
    hidden: Symbol('hidden'),
    items: function* () {
      yield undefined
      yield { toJSON: () => undefined }
      yield 3
    },
    tail: true,
  })
  expect(await streamed.json()).toEqual({ items: [null, null, 3], tail: true })
})

it('frames every SSE data and comment line, including bare carriage returns', async () => {
  const stream = response.sse(['one\rtwo', { comment: 'a\rb', data: 'three\r\nfour\rfive' }])
  expect(await stream.text()).toBe('data: one\ndata: two\n\n: a\n: b\ndata: three\ndata: four\ndata: five\n\n')
})

it('sends a comment-only keepalive event without data lines', async () => {
  const stream = response.sse([{ comment: 'keepalive', data: undefined }, { event: 'done', data: 'bye' }])
  expect(await stream.text()).toBe(': keepalive\n\nevent: done\ndata: bye\n\n')
})
