import { expect, test } from 'bun:test'
import { applyCompression } from '../../storage/framework/defaults/app/Middleware/Compress'
import { applyConvertEmptyStringsToNull } from '../../storage/framework/defaults/app/Middleware/ConvertEmptyStringsToNull'
import { applySetCacheHeaders } from '../../storage/framework/defaults/app/Middleware/SetCacheHeaders'
import { applyTrimStrings } from '../../storage/framework/defaults/app/Middleware/TrimStrings'

const url = 'http://localhost/items'

test.each([204, 205])('etag generation leaves a %i response bodyless', async (status) => {
  const result = await applySetCacheHeaders(new Request(url), new Response(null, { status }), { etag: true, noCache: true })
  expect(result.status).toBe(status)
  expect(result.headers.get('cache-control')).toBe('no-cache')
  expect(result.headers.has('etag')).toBeFalse()
  expect(result.body).toBeNull()
})

test.each([301, 404, 500])('conditional requests preserve %i responses with validators', async (status) => {
  for (const header of ['if-match', 'if-none-match']) {
    const request = new Request(url, { headers: { [header]: header === 'if-match' ? '"other"' : '"match"' } })
    const response = new Response('message', { status, headers: { etag: '"match"' } })
    const result = await applySetCacheHeaders(request, response)
    expect(result.status).toBe(status)
    expect(await result.text()).toBe('message')
  }
})

test('automatic ETags describe complete representations only', async () => {
  const partial = new Response('part', { status: 206, headers: { 'content-range': 'bytes 0-3/10' } })
  const result = await applySetCacheHeaders(new Request(url), partial, { etag: true })
  expect(result.headers.has('etag')).toBeFalse()
  expect(await result.text()).toBe('part')
})

const gzip = new Request(url, { headers: { 'accept-encoding': 'gzip' } })
const payload = 'x'.repeat(2048)

test('compression preserves the original byte range and its length', async () => {
  const response = new Response(payload, { status: 206, headers: { 'content-range': 'bytes 0-2047/4096', 'content-length': '2048' } })
  const result = await applyCompression(gzip, response)
  expect(result.headers.has('content-encoding')).toBeFalse()
  expect(result.headers.get('content-length')).toBe('2048')
  expect(await result.text()).toBe(payload)
})

test('automatic ETags leave server-sent events streaming', async () => {
  const response = new Response('data: hello\n\n', { headers: { 'content-type': 'Text/Event-Stream; charset=utf-8' } })
  const result = await applySetCacheHeaders(new Request(url), response, { etag: true })
  expect(response.bodyUsed).toBeFalse()
  expect(result.headers.has('etag')).toBeFalse()
  expect(await result.text()).toBe('data: hello\n\n')
})

test('compression honors no-transform without reading the response', async () => {
  const response = new Response(payload, { headers: { 'cache-control': 'private, NO-TRANSFORM, max-age=30' } })
  expect(await applyCompression(gzip, response)).toBe(response)
  expect(response.bodyUsed).toBeFalse()
})

test('compression recognizes the x-gzip alias with its quality weight', async () => {
  const request = new Request(url, { headers: { 'accept-encoding': 'br;q=0.3, x-gzip;q=0.7' } })
  const result = await applyCompression(request, new Response(payload))
  expect(result.headers.get('content-encoding')).toBe('gzip')
  expect(new TextDecoder().decode(Bun.gunzipSync(await result.bytes()))).toBe(payload)
})

test('Vary uses complete field names for both encoded and identity responses and preserves *', async () => {
  for (const request of [gzip, new Request(url)]) {
    for (const vary of ['*', 'Origin, accept-encoding', 'X-Accept-Encoding']) {
      const result = await applyCompression(request, new Response(payload, { headers: { vary } }))
      expect(result.headers.get('vary')).toBe(vary === 'X-Accept-Encoding' ? 'X-Accept-Encoding, Accept-Encoding' : vary)
    }
  }
})

test('a comma in an opaque ETag stays inside the validator', async () => {
  const request = new Request(url, { headers: { 'if-none-match': '"old", W/"a,b"' } })
  const result = await applySetCacheHeaders(request, new Response(payload, { headers: { etag: '"a,b"' } }))
  expect(result.status).toBe(304)
})

test.each(['if-match', 'if-none-match'])('a short-circuited %s cancels the unused stream', async (header) => {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true } })
  const request = new Request(url, { headers: { [header]: header === 'if-match' ? '"other"' : '"match"' } })
  const result = await applySetCacheHeaders(request, new Response(body, { headers: { etag: '"match"', 'content-encoding': 'gzip' } }))
  expect(result.status).toBe(header === 'if-match' ? 412 : 304)
  expect(cancelled).toBeTrue()
  expect(result.headers.has('content-encoding')).toBeFalse()
})

test('a public route cache policy does not replace an error response policy', async () => {
  const response = new Response('retry later', { status: 503, headers: { 'cache-control': 'no-store' } })
  const result = await applySetCacheHeaders(new Request(url), response, { public: true, maxAge: 60 })
  expect(result.headers.get('cache-control')).toBe('no-store')
})

test('parsed form and query dictionaries retain their null prototypes through normalization', () => {
  const request = {
    formBody: Object.assign(Object.create(null), { tags: ['  first ', '  '], password: '  keep  ' }),
    query: Object.assign(Object.create(null), { term: '  ', keep: '' }),
  }
  applyTrimStrings(request)
  applyConvertEmptyStringsToNull(request, { except: ['keep'] })
  expect(request.formBody.tags).toEqual(['first', null])
  expect(request.formBody.password).toBe('  keep  ')
  expect(request.query.term).toBeNull()
  expect(request.query.keep).toBe('')
  expect(Object.getPrototypeOf(request.formBody)).toBeNull()
  expect(Object.getPrototypeOf(request.query)).toBeNull()
})
