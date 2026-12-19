import { afterEach, describe, expect, test } from 'bun:test'
import { applyCachePolicy } from '../src/cache-control'
import { buildCspHeader } from '../src/csp'
import { defer, flushDeferred, getDeferredCallbacks } from '../src/defer'
import {
  createIdempotencyMiddleware,
  createTrimStringsMiddleware,
} from '../src/http-middleware'
import { CacheRateLimitStorage } from '../src/security-settings'
import { createStacksRouter, resetRouterIdempotencyStore } from '../src/stacks-router'

describe('wave 2 router core hardening (#1-#9)', () => {
  afterEach(() => {
    resetRouterIdempotencyStore()
    flushDeferred()
  })

  test('#1: 4xx JSON response still runs post-response stages (deprecation, idempotency completion) and runs _afterResponse once', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    let afterCount = 0
    let handlerCount = 0

    router.use(async (req, next) => {
      req._afterResponse = req._afterResponse ?? []
      req._afterResponse.push(() => { afterCount++ })
      return await next()
    })

    router.post('/fail-json', () => {
      handlerCount++
      return Response.json({ error: 'bad input' }, { status: 422 })
    }).deprecate({ sunset: '2027-01-01' }).middleware('idempotent')

    const makeReq = () => new Request('http://localhost/fail-json', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'key-422-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ x: 1 }),
    })

    const res1 = await router.handleRequest(makeReq())
    expect(res1.status).toBe(422)
    expect(res1.headers.get('Deprecation')).toBeTruthy()
    expect(res1.headers.get('Idempotency-Key')).toBe('key-422-1')
    expect(afterCount).toBe(1)

    // Second request must replay 422 (NOT 409 stuck in pending!)
    const res2 = await router.handleRequest(makeReq())
    expect(res2.status).toBe(422)
    expect(res2.headers.get('Idempotency-Replayed')).toBe('true')
    expect(handlerCount).toBe(1)
  })

  test('#2: router idempotent middleware deduplicates concurrent POSTs atomically and preserves binary bytes', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    let calls = 0
    const pngSignature = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0xFF, 0x00, 0xFE])

    router.post('/binary-op', async () => {
      calls++
      await Bun.sleep(20)
      return new Response(pngSignature, {
        status: 201,
        headers: { 'Content-Type': 'application/octet-stream' },
      })
    }).middleware('idempotent')

    const mk = () => new Request('http://localhost/binary-op', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'bin-key-1' },
      body: 'payload',
    })

    const [a, b] = await Promise.all([router.handleRequest(mk()), router.handleRequest(mk())])
    expect(calls).toBe(1)
    expect([a.status, b.status].sort()).toEqual([201, 409])

    const replayed = await router.handleRequest(mk())
    expect(replayed.status).toBe(201)
    expect(replayed.headers.get('Idempotency-Replayed')).toBe('true')
    const replayedBytes = new Uint8Array(await replayed.arrayBuffer())
    expect(Array.from(replayedBytes)).toEqual(Array.from(pngSignature))
  })

  test('#3: applyCachePolicy checks existing ETag before reading body and cancels stream on 304; oversized chunked streams pass through', async () => {
    let pulled = false
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled = true
        controller.enqueue(new TextEncoder().encode('should not be read'))
        controller.close()
      },
      cancel() {
        cancelled = true
      },
    })
    const res = new Response(stream, {
      status: 200,
      headers: { 'ETag': '"v1"', 'Content-Encoding': 'gzip', 'Set-Cookie': 'a=1' },
    })
    const req = new Request('http://localhost/cached', {
      headers: { 'If-None-Match': '"v1"' },
    })
    const out = await applyCachePolicy(req, res, { public: true, maxAge: 60 })
    expect(out.status).toBe(304)
    expect(pulled).toBe(false)
    expect(cancelled).toBe(true)
    expect(out.headers.get('content-encoding')).toBeNull()
    expect(out.headers.get('set-cookie')).toBeNull()

    // Chunked response > 2 MiB with no Content-Length passes through without ETag
    let chunkCount = 0
    const bigStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunkCount >= 5) {
          controller.close()
          return
        }
        chunkCount++
        controller.enqueue(new Uint8Array(512 * 1024)) // 5 * 512 KiB = 2.5 MiB
      },
    })
    const bigOut = await applyCachePolicy(
      new Request('http://localhost/big'),
      new Response(bigStream, { status: 200, headers: { 'Content-Type': 'text/plain' } }),
      { public: true, maxAge: 60, etag: true },
    )
    expect(bigOut.headers.get('etag')).toBeNull()
    const totalBytes = (await bigOut.arrayBuffer()).byteLength
    expect(totalBytes).toBe(5 * 512 * 1024)
  })

  test('#4: applySetCacheHeadersIfConfigured strips content-encoding/set-cookie on 304 and cancels unread stream', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    let cancelled = false
    router.get('/etag-304', () => {
      const stream = new ReadableStream<Uint8Array>({
        cancel() { cancelled = true },
      })
      return new Response(stream, {
        status: 200,
        headers: { 'ETag': '"abc"', 'Content-Encoding': 'br', 'Set-Cookie': 's=1' },
      })
    }).middleware('cache.headers:public;max_age=60')

    const res = await router.handleRequest(new Request('http://localhost/etag-304', {
      headers: { 'If-None-Match': '"abc"' },
    }))
    expect(res.status).toBe(304)
    expect(cancelled).toBe(true)
    expect(res.headers.get('content-encoding')).toBeNull()
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  test('cache.headers does not derive a full entity tag from a byte range', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    router.get('/partial', () => new Response('abc', { status: 206 })).middleware('cache.headers:etag')
    router.get('/range', () => new Response('abc', { headers: { 'Content-Range': 'bytes 0-2/6' } })).middleware('cache.headers:etag')
    for (const path of ['/partial', '/range']) {
      const result = await router.handleRequest(new Request(`http://localhost${path}`))
      expect(result.headers.get('etag')).toBeNull()
      expect(await result.text()).toBe('abc')
    }
  })

  test('cache.headers handles quoted commas, standalone wildcards and bodyless responses', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    router.get('/conditional', () => new Response('abc', {
      headers: { 'ETag': '"a,b"', 'Content-Range': 'bytes 0-2/6', 'Content-Encoding': 'br', 'Content-Length': '3' },
    })).middleware('cache.headers:etag')
    const read = (headers: Record<string, string>) => router.handleRequest(new Request('http://localhost/conditional', { headers }))
    expect((await read({ 'If-None-Match': '"other", *' })).status).toBe(200)
    expect((await read({ 'If-None-Match': '*' })).status).toBe(304)
    expect((await read({ 'If-Match': '"other", "a,b"' })).status).toBe(200)
    const unchanged = await read({ 'If-None-Match': '"other", W/"a,b"' })
    const failed = await read({ 'If-Match': 'W/"a,b"' })
    expect(unchanged.status).toBe(304)
    expect(failed.status).toBe(412)
    for (const result of [unchanged, failed]) {
      expect(result.headers.get('etag')).toBe('"a,b"')
      for (const name of ['content-type', 'content-length', 'content-range', 'content-encoding'])
        expect(result.headers.has(name)).toBe(false)
    }
  })

  test('#5: CacheRateLimitStorage.getCount() and reset() address windowed keys when atomic increment() is used', async () => {
    const map = new Map<string, number>()
    const atomicStore = {
      async get<T>(key: string): Promise<T | null> {
        return (map.has(key) ? map.get(key) : null) as T | null
      },
      async set(key: string, value: unknown): Promise<void> {
        map.set(key, Number(value))
      },
      async del(key: string): Promise<void> {
        map.delete(key)
      },
      async increment(key: string, amount = 1): Promise<number> {
        const next = (map.get(key) ?? 0) + amount
        map.set(key, next)
        return next
      },
    }

    const storage = new CacheRateLimitStorage(atomicStore)
    const r1 = await storage.increment('ip:1.2.3.4', 60_000)
    const r2 = await storage.increment('ip:1.2.3.4', 60_000)
    expect(r1.count).toBe(1)
    expect(r2.count).toBe(2)
    expect(await storage.getCount('ip:1.2.3.4')).toBe(2)

    await storage.reset('ip:1.2.3.4')
    expect(await storage.getCount('ip:1.2.3.4')).toBe(0)
  })

  test('#6: createIdempotencyMiddleware releases inProcessClaims when store throws and streams oversized responses', async () => {
    let failGet = true
    const flakyStore = {
      data: new Map<string, any>(),
      async get(key: string) {
        if (failGet)
          throw new Error('redis hiccup')
        return this.data.get(key) ?? null
      },
      async set(key: string, val: any) {
        this.data.set(key, val)
      },
      async delete(key: string) {
        this.data.delete(key)
      },
    }
    const mw = createIdempotencyMiddleware({ store: flakyStore, maxBodyBytes: 16 })
    const makeReq = () => new Request('http://localhost/pay', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'k-flaky' },
      body: 'abc',
    }) as any

    await expect(mw(makeReq(), async () => new Response('ok'))).rejects.toThrow('redis hiccup')
    failGet = false
    // Must NOT be permanently locked at 409!
    const okRes = await mw(makeReq(), async () => new Response('01234567890123456789')) // 20 bytes > 16
    expect(okRes?.status).toBe(200)
    expect(await okRes?.text()).toBe('01234567890123456789')
    // Oversized body was NOT cached
    expect(flakyStore.data.size).toBe(0)
  })

  test('#7: createTrimStringsMiddleware preserves Date/Uint8Array/Blob, strips __proto__/constructor, and survives cycles', async () => {
    const mw = createTrimStringsMiddleware()
    const now = new Date('2026-01-01T00:00:00Z')
    const bin = new Uint8Array([1, 2, 3])
    const blob = new Blob(['hello'])
    const cyclic: Record<string, unknown> = { name: '  Alice  ', now, bin, blob }
    cyclic.self = cyclic
    Object.defineProperty(cyclic, '__proto__', { value: { polluted: true }, enumerable: true })

    const req = new Request('http://localhost/profile', { method: 'POST' }) as any
    req.jsonBody = cyclic
    await mw(req, async () => new Response('ok'))

    expect(req.jsonBody.name).toBe('Alice')
    expect(req.jsonBody.now).toBe(now)
    expect(req.jsonBody.bin).toBe(bin)
    expect(req.jsonBody.blob).toBe(blob)
    expect(Object.prototype.hasOwnProperty.call(req.jsonBody, '__proto__')).toBe(false)
  })

  test('#8: buildCspHeader rejects boolean directive keys with semicolons or invalid characters', () => {
    const header = buildCspHeader({
      directives: {
        'upgrade-insecure-requests': true,
        'upgrade-insecure-requests; script-src *': true,
        'bad\r\nheader': true,
      },
    })
    expect(header).toBe('upgrade-insecure-requests')
    expect(header).not.toContain('script-src')
  })

  test('#9: defer() fallback scope caps pending callbacks outside ALS request scopes', () => {
    for (let i = 0; i < 1_200; i++)
      defer(() => {})
    expect(getDeferredCallbacks().length).toBeLessThanOrEqual(1_000)
  })
})
