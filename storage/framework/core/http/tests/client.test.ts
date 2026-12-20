import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Http,
  HttpRequestException,
  HttpResponse,
  StrayRequestException,
} from '../src'

const tempDirs: string[] = []
const servers: Array<ReturnType<typeof Bun.serve>> = []

afterEach(() => {
  Http.restore()
  while (servers.length > 0) {
    servers.pop()!.stop(true)
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Http.fake() & recording assertions', () => {
  it('fakes all requests with 200 empty when called with no arguments', async () => {
    Http.fake()

    const res = await Http.get('https://example.com/anything')
    expect(res.ok()).toBe(true)
    expect(res.status()).toBe(200)
    expect(res.body()).toBe('')
    Http.assertSentCount(1)
  })

  it('matches wildcard URL patterns (with and without scheme) and callback stubs', async () => {
    Http.fake({
      'api.github.com/*': Http.response({ repo: 'stacks' }, 200, { 'X-RateLimit-Remaining': '59' }),
      'https://example.com/users/*': req => Http.response({ url: req.url(), method: req.method() }, 201),
    })

    const gh = await Http.get('https://api.github.com/repos/stacksjs/stacks')
    expect(gh.ok()).toBe(true)
    expect(gh.json('repo')).toBe('stacks')
    expect(gh.header('x-ratelimit-remaining')).toBe('59')

    const user = await Http.post('https://example.com/users/42', { name: 'Ada' })
    expect(user.status()).toBe(201)
    expect(user.successful()).toBe(true)
    expect(user.json('method')).toBe('POST')

    Http.assertSentCount(2)
    Http.assertSent(req => req.url().includes('api.github.com'))
    Http.assertSent((req, res) => req.method() === 'POST' && req.data().name === 'Ada' && res.status() === 201)
    Http.assertNotSent(req => req.url().includes('stripe.com'))
    Http.assertSentInOrder([
      req => req.url().includes('api.github.com'),
      req => req.url().includes('example.com/users/42'),
    ])
    expect(Http.recorded(req => req.method() === 'POST')).toHaveLength(1)
  })

  it('supports global callback fake and assertNothingSent()', async () => {
    Http.fake(req => Http.response({ echoed: req.header('x-trace') }, 200))
    Http.assertNothingSent()

    const res = await Http.withHeaders({ 'X-Trace': 'abc' }).get('https://service.test/ping')
    expect(res.json('echoed')).toBe('abc')
    expect(() => Http.assertNothingSent()).toThrow()
    expect(() => Http.assertSent(req => req.url().includes('never-called'))).toThrow()
    expect(() => Http.assertNotSent(req => req.url().includes('service.test'))).toThrow()
    expect(() => Http.assertSentCount(99)).toThrow()
  })

  it('supports Http.fakeSequence() with push, pushStatus, pushError, and whenEmpty', async () => {
    Http.fakeSequence('https://seq.test/*')
      .push({ step: 1 }, 200)
      .pushStatus(204)
      .pushError(new Error('network blip'))
      .whenEmpty(Http.response({ exhausted: true }, 410))

    const r1 = await Http.get('https://seq.test/a')
    expect(r1.json('step')).toBe(1)

    const r2 = await Http.get('https://seq.test/b')
    expect(r2.status()).toBe(204)
    expect(r2.noContent()).toBe(true)

    await expect(Http.get('https://seq.test/c')).rejects.toThrow('network blip')

    const r4 = await Http.get('https://seq.test/d')
    expect(r4.status()).toBe(410)
    expect(r4.json('exhausted')).toBe(true)
  })

  it('prevents stray requests and honors allowStrayRequests(patterns)', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ live: true }),
    })
    servers.push(server)
    const liveUrl = `http://127.0.0.1:${server.port}/ok`

    Http.fake({ 'https://stubbed.test/*': Http.response({ ok: true }) })
    Http.preventStrayRequests()

    const stubbed = await Http.get('https://stubbed.test/hello')
    expect(stubbed.json('ok')).toBe(true)

    let caught: unknown
    try {
      await Http.get('https://unmocked.test/fail')
    }
    catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(StrayRequestException)

    // Allow only localhost server through
    Http.allowStrayRequests([`127.0.0.1:${server.port}/*`])
    const live = await Http.get(liveUrl)
    expect(live.json('live')).toBe(true)

    // Still blocks other unmocked domains
    await expect(Http.get('https://still-blocked.test/nope')).rejects.toBeInstanceOf(StrayRequestException)
  })
})

describe('Http.pool() concurrency', () => {
  it('executes named pool requests concurrently and returns keyed responses/errors', async () => {
    Http.fake({
      'https://api.test/users': async () => {
        await new Promise(r => setTimeout(r, 20))
        return Http.response([{ id: 1 }])
      },
      'https://api.test/posts': async () => {
        await new Promise(r => setTimeout(r, 20))
        return Http.response([{ id: 99 }])
      },
      'https://api.test/boom': () => {
        throw new Error('upstream crashed')
      },
    })

    const results = await Http.pool(pool => [
      pool.as('users').withToken('secret').get('https://api.test/users'),
      pool.as('posts').get('https://api.test/posts'),
      pool.as('boom').get('https://api.test/boom'),
    ]) as Record<string, HttpResponse | Error>

    expect(results.users).toBeInstanceOf(HttpResponse)
    expect((results.users as HttpResponse).json()).toEqual([{ id: 1 }])
    expect((results.posts as HttpResponse).json()).toEqual([{ id: 99 }])
    expect(results.boom).toBeInstanceOf(Error)
    expect((results.boom as Error).message).toBe('upstream crashed')
  })

  it('returns an array when pool entries are unnamed', async () => {
    Http.fake({
      'https://api.test/1': Http.response({ n: 1 }),
      'https://api.test/2': Http.response({ n: 2 }),
    })

    const results = await Http.pool(pool => [
      pool.get('https://api.test/1'),
      pool.get('https://api.test/2'),
    ]) as Array<HttpResponse | Error>

    expect(Array.isArray(results)).toBe(true)
    expect((results[0] as HttpResponse).json('n')).toBe(1)
    expect((results[1] as HttpResponse).json('n')).toBe(2)
  })
})

describe('Http.retry()', () => {
  it('retries on 5xx, network errors, and 429 honoring Retry-After', async () => {
    Http.fakeSequence('https://flaky.test/*')
      .pushError(new Error('ECONNRESET'))
      .push({ err: 'overloaded' }, 503)
      .push({ err: 'rate limited' }, 429, { 'Retry-After': '0.03' })
      .push({ ok: true }, 200)

    const started = Date.now()
    const res = await Http.retry(4, attempt => attempt * 5).get('https://flaky.test/data')
    const elapsed = Date.now() - started

    expect(res.ok()).toBe(true)
    expect(res.json('ok')).toBe(true)
    expect(elapsed).toBeGreaterThanOrEqual(25)
  })

  it('supports custom when() predicate and throwOnFail = true vs false', async () => {
    Http.fakeSequence('https://custom-retry.test/*')
      .push({ reason: 'try again' }, 409)
      .push({ recovered: true }, 200)

    const recovered = await Http.retry(
      3,
      5,
      (_err, res) => res?.status() === 409,
    ).get('https://custom-retry.test/a')
    expect(recovered.json('recovered')).toBe(true)

    // Exhaust retries with throwOnFail = true (default)
    Http.restore()
    Http.fake({ 'https://always-500.test/*': Http.response({ error: 'down' }, 500) })
    await expect(Http.retry(2, 1).get('https://always-500.test/x')).rejects.toBeInstanceOf(HttpRequestException)

    // Exhaust retries with throwOnFail = false returns last response
    const failedRes = await Http.retry(2, 1, undefined, false).get('https://always-500.test/x')
    expect(failedRes.serverError()).toBe(true)
    expect(failedRes.status()).toBe(500)
  })
})

describe('Middleware, lifecycle, builder methods, redirects & sink', () => {
  it('runs request middleware, beforeSending hooks, and response middleware', async () => {
    const events: string[] = []
    Http.fake({
      'https://mw.test/*': req => Http.response({
        headerSeen: req.header('x-mw'),
        querySeen: req.data().extra,
      }),
    })

    const res = await Http
      .baseUrl('https://mw.test')
      .withToken('tok-123')
      .withQueryParameters({ page: 1 })
      .withRequestMiddleware((ctx) => {
        events.push('req-mw')
        ctx.headers['x-mw'] = 'injected'
        ctx.query.extra = 'yes'
      })
      .beforeSending((req) => {
        events.push(`before:${req.header('authorization')}`)
      })
      .withResponseMiddleware((response) => {
        events.push('res-mw')
        return Http.response({ ...response.json<Record<string, unknown>>(), wrapped: true }, response.status())
      })
      .get('/items')

    expect(events).toEqual(['req-mw', 'before:Bearer tok-123', 'res-mw'])
    expect(res.json()).toEqual({ headerSeen: 'injected', querySeen: 'yes', wrapped: true })
  })

  it('supports basicAuth, asForm, asMultipart + attach, acceptJson, and response helpers', async () => {
    Http.fake({
      'https://auth.test/*': req => Http.response({
        auth: req.header('authorization'),
        accept: req.header('accept'),
        isForm: req.isForm(),
        isMultipart: req.isMultipart(),
        hasDoc: req.hasFile('doc', 'hello file', 'note.txt'),
        data: req.data(),
      }),
    })

    const formRes = await Http
      .withBasicAuth('alice', 'pw')
      .acceptJson()
      .asForm()
      .post('https://auth.test/form', { key: 'val' })

    expect(formRes.json('auth')).toBe(`Basic ${Buffer.from('alice:pw').toString('base64')}`)
    expect(formRes.json('accept')).toBe('application/json')
    expect(formRes.json('isForm')).toBe(true)
    expect(formRes.json('data.key')).toBe('val')

    // Nested values go in bracket notation, not as `[object Object]` or `a,b`.
    let sentBody = ''
    Http.fake({ 'https://form.test/*': (req) => { sentBody = String(req.body()); return Http.response({}) } })
    await Http.asForm().post('https://form.test/nested', { user: { name: 'Ada' }, tags: ['a', 'b'], n: 1 })
    expect(decodeURIComponent(sentBody)).toBe('user[name]=Ada&tags[0]=a&tags[1]=b&n=1')

    const multiRes = await Http
      .attach('doc', 'hello file', 'note.txt')
      .post('https://auth.test/upload', { title: 'Report' })

    expect(multiRes.json('isMultipart')).toBe(true)
    expect(multiRes.json('hasDoc')).toBe(true)
    expect(multiRes.json('data.title')).toBe('Report')
  })

  it('handles response helpers: json dot paths, collect, throw, throwIf, throwUnless, onError', async () => {
    const okRes = Http.response({ user: { name: 'Ada' }, tags: ['a', 'b'] }, 200)
    expect(okRes.ok()).toBe(true)
    expect(okRes.successful()).toBe(true)
    expect(okRes.failed()).toBe(false)
    expect(okRes.json('user.name')).toBe('Ada')
    expect(okRes.json('user.missing', 'fallback')).toBe('fallback')
    expect(okRes.collect('tags')).toEqual(['a', 'b'])
    expect(okRes.throw()).toBe(okRes)
    expect(okRes.throwIf(true)).toBe(okRes)
    expect(okRes.throwUnless(false)).toBe(okRes)

    const redirRes = Http.response('', 302, { Location: '/next' })
    expect(redirRes.redirect()).toBe(true)
    expect(redirRes.failed()).toBe(false)

    const errRes = Http.response({ message: 'Forbidden' }, 403)
    expect(errRes.failed()).toBe(true)
    expect(errRes.clientError()).toBe(true)
    expect(errRes.serverError()).toBe(false)

    let sawError = false
    errRes.onError(() => { sawError = true })
    expect(sawError).toBe(true)

    let cbCalled = false
    expect(() => errRes.throw(() => { cbCalled = true })).toThrow(HttpRequestException)
    expect(cbCalled).toBe(true)

    expect(errRes.throwIf(false)).toBe(errRes)
    expect(() => errRes.throwIf(r => r.status() === 403)).toThrow(HttpRequestException)
    expect(errRes.throwUnless(true)).toBe(errRes)
    expect(() => errRes.throwUnless(false)).toThrow(HttpRequestException)
  })

  it('streams response body to disk with sink() and enforces maxRedirects() against a real server', async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname
        if (path === '/r1')
          return new Response(null, { status: 302, headers: { Location: '/r2' } })
        if (path === '/r2')
          return new Response(null, { status: 302, headers: { Location: '/final' } })
        if (path === '/final')
          return new Response('downloaded-payload', { status: 200 })
        return new Response('not found', { status: 404 })
      },
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`

    // maxRedirects(0) returns the 302 without following
    const noRedirect = await Http.maxRedirects(0).get(`${base}/r1`)
    expect(noRedirect.redirect()).toBe(true)
    expect(noRedirect.status()).toBe(302)

    // maxRedirects(1) fails when 2 redirects are needed
    await expect(Http.maxRedirects(1).get(`${base}/r1`)).rejects.toThrow('Exceeded maximum redirects')

    // maxRedirects(2) succeeds and sink() writes payload to disk
    const dir = mkdtempSync(join(tmpdir(), 'stacks-http-sink-'))
    tempDirs.push(dir)
    const outFile = join(dir, 'out.txt')

    const downloaded = await Http.maxRedirects(2).sink(outFile).get(`${base}/r1`)
    expect(downloaded.ok()).toBe(true)
    expect(downloaded.body()).toBe('downloaded-payload')
    expect(readFileSync(outFile, 'utf8')).toBe('downloaded-payload')
  })
})

it('does not replay rejected writes even when the retry predicate accepts network errors', async () => {
  Http.fakeSequence().push('invalid', 422).pushStatus(201)
  await expect(Http.retry(3).post('https://api.test/orders')).rejects.toThrow('422')
  Http.assertSentCount(1)

  Http.restore()
  Http.fakeSequence().pushStatus(409).pushStatus(201)
  const retry = Http.retry(2, 0, (error, response) => response === undefined && !!error)
  await expect(retry.post('https://api.test/orders')).rejects.toThrow('409')
  Http.assertSentCount(1)
})

it('propagates response middleware and retry callback failures without resending writes', async () => {
  const fail = (): never => { throw new Error('local failure') }
  for (const request of [
    Http.retry(3).withResponseMiddleware(fail),
    Http.retry(3, 0, (error) => error ? true : fail()),
    Http.retry(3, (attempt, error) => error ? attempt : fail()),
  ]) {
    Http.restore()
    Http.fakeSequence().pushStatus(503).pushStatus(201)
    await expect(request.post('https://api.test/orders')).rejects.toThrow('local failure')
    Http.assertSentCount(1)
  }
})

it('uploads only the selected Buffer view as a multipart attachment', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const form = await request.formData()
      return new Response(form.get('file') as File)
    },
  })
  servers.push(server)
  const view = Buffer.from('prefixpayloadsuffix').subarray(6, 13)
  const response = await Http.attach('file', view, 'data.bin').post(server.url.href)
  expect(response.body()).toBe('payload')
})

it('converts a Buffer view to Fetch without returning surrounding bytes', async () => {
  const view = Buffer.from('before|selected|after').subarray(7, 15)
  expect(await Http.response(view).toFetchResponse().text()).toBe('selected')
})

it('preserves a streamed response when converting directly from sink to Fetch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-http-sink-'))
  tempDirs.push(dir)
  const response = await HttpResponse.fromFetchResponse(new Response('payload'), join(dir, 'download'))
  expect(await response.toFetchResponse().text()).toBe('payload')
})

it('retains repeated FormData fields and files alongside attachments without mutating the input', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const data = await request.formData()
      return Response.json({
        tags: data.getAll('tag'),
        file: (data.get('avatar') as File | null)?.name,
        note: await (data.get('note') as File).text(),
      })
    },
  })
  servers.push(server)
  const form = new FormData()
  form.append('tag', 'first')
  form.append('tag', 'second')
  form.append('avatar', new File(['bytes'], 'avatar.png'))
  const response = await Http.attach('note', 'content', 'note.txt').post(server.url.href, form)
  expect(response.json()).toEqual({ tags: ['first', 'second'], file: 'avatar.png', note: 'content' })
  expect(form.has('note')).toBe(false)
})

it('omits attachments and bodies on GET and HEAD even when reusing an upload builder', async () => {
  Http.fake()
  const request = Http.attach('note', 'content', 'note.txt')
  await request.get('https://api.test/files')
  await request.head('https://api.test/files')
  await request.post('https://api.test/files')
  Http.assertSentInOrder([
    req => req.body() === undefined && !req.isMultipart(),
    req => req.body() === undefined && !req.hasFile('note'),
    req => req.isMultipart() && req.hasFile('note'),
  ])
})

it('keeps multipart file values and original names when overriding the media type', async () => {
  const file = new File(['avatar'], 'me.png', { type: 'image/png' })
  Http.fake()
  await Http.attach('copy', file, undefined, { 'Content-Type': 'application/octet-stream' })
    .post('https://api.test/profile', { avatar: file })
  const form = Http.recorded()[0]![0].body() as FormData
  expect((form.get('avatar') as File).name).toBe('me.png')
  const copy = form.get('copy') as File
  expect(copy.type).toBe('application/octet-stream')
  expect(copy.name).toBe('me.png')
  expect(await copy.text()).toBe('avatar')
})

it('sends ArrayBuffer and offset binary views as bytes instead of JSON', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      return new Response(await request.arrayBuffer())
    },
  })
  servers.push(server)
  const bytes = new Uint8Array([10, 255, 0, 20])
  const raw = await Http.put(server.url.href, bytes.buffer)
  expect([...raw.bytes()]).toEqual([10, 255, 0, 20])
  const view = await Http.put(server.url.href, new DataView(bytes.buffer, 1, 2))
  expect([...view.bytes()]).toEqual([255, 0])
})

it('sends URLSearchParams without losing repeated fields or form encoding', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      return Response.json({ type: request.headers.get('content-type'), text: await request.text() })
    },
  })
  servers.push(server)
  const params = new URLSearchParams([['tag', 'a+b'], ['tag', 'c d']])
  for (const request of [Http.create(), Http.asForm()]) {
    const result = await request.post(server.url.href, params)
    expect(result.json('type')).toContain('application/x-www-form-urlencoded')
    expect(result.json('text')).toBe('tag=a%2Bb&tag=c+d')
  }
})

it('records query strings and pre-encoded fields together with typed request data', async () => {
  Http.fake(req => Http.response(req.data()))
  const json = await Http.asJson().post('https://api.test/page?lang=en', '{"author":"Ada"}')
  expect(json.json()).toEqual({ lang: 'en', author: 'Ada' })
  const encoded = await Http.asForm().post('https://api.test/page?lang=en', 'q=a%2Bb')
  expect(encoded.json()).toEqual({ lang: 'en', q: 'a+b' })
  const object = await Http.withQueryParameters({ limit: 3 }).post('https://api.test/page?lang=en', { active: true })
  expect(object.json()).toEqual({ lang: 'en', limit: 3, active: true })
})

it('checks all repeated file fields and original file names in upload assertions', async () => {
  Http.fake()
  await Http.attach('photos', 'one', 'one.jpg')
    .attach('photos', 'two', 'two.jpg')
    .attach('cover', new File(['cover'], 'cover.jpg'))
    .post('https://api.test/photos')
  Http.assertSent(req => req.hasFile('photos', 'two', 'two.jpg'))
  Http.assertSent(req => req.hasFile('cover', undefined, 'cover.jpg'))
  Http.assertNotSent(req => req.hasFile('photos', 'one', 'two.jpg'))
})

it('rejects retry counts too large to advance by one attempt', () => {
  expect(() => Http.retry(Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError)
})

it('does not resend a successful POST when saving its response fails', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'stacks-http-sink-'))
  tempDirs.push(directory)
  let writes = 0
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      writes++
      return new Response('created', { status: 201 })
    },
  })
  servers.push(server)
  await expect(Http.retry(3, 0).sink(directory).post(server.url.href)).rejects.toThrow()
  expect(writes).toBe(1)
})

it('does not retry local hook or fake sink failures', async () => {
  let attempts = 0
  Http.fake()
  const request = Http.retry(3, 0).beforeSending(() => {
    attempts++
    throw new Error('hook failed')
  })
  await expect(request.post('https://api.test/orders')).rejects.toThrow('hook failed')
  expect(attempts).toBe(1)

  attempts = 0
  const directory = mkdtempSync(join(tmpdir(), 'stacks-http-sink-'))
  tempDirs.push(directory)
  const fake = Http.retry(3, 0).beforeSending(() => { attempts++ }).sink(directory)
  await expect(fake.post('https://api.test/orders')).rejects.toThrow()
  expect(attempts).toBe(1)
})
