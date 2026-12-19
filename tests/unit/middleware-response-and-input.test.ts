import { expect, test } from 'bun:test'
import { applyCompression } from '../../storage/framework/defaults/app/Middleware/Compress'
import { applySetCacheHeaders } from '../../storage/framework/defaults/app/Middleware/SetCacheHeaders'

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
