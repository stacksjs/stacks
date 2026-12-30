import { expect, test } from 'bun:test'
import * as bodies from '../src/body'
import * as csp from '../src/csp'

test('CSP reports honor small limits and release stream locks', async () => {
  const receive = csp.createCspReportHandler({ maxBytes: 16 })
  const req = new Request('https://app.test', { method: 'POST', body: JSON.stringify(['é'.repeat(8)]) })
  expect((await receive(req)).status).toBe(413)
  expect(req.body?.locked).toBe(false)
  expect(() => csp.createCspReportHandler({ maxBytes: NaN })).toThrow(RangeError)
})

test('CSP summaries omit credentials, paths, queries, documents, other report types and malformed text', () => {
  const body = { blockedURL: 'https://a:b@cdn.test:8443/file?secret', effectiveDirective: 'img-src', documentURL: 'https://a.test/private' }
  expect(csp.summarizeCspReports([{ type: 'csp-violation', body }, { type: 'deprecation', body }, { body: { effectiveDirective: ['script-src'] } }]))
    .toEqual([{ directive: 'img-src', blocked: 'https://cdn.test:8443' }])
  expect(csp.summarizeCspReports({ 'csp-report': { 'violated-directive': "script-src 'self'", 'blocked-uri': 'data:text/plain,private' } }))
    .toEqual([{ directive: 'script-src', blocked: 'data:' }])
  expect(csp.summarizeCspReports(Array.from({ length: 100 }, () => ({ body })))).toHaveLength(10)
})

test('raw uploads preserve binary bytes and bound the stream even with a short declared length', async () => {
  const request = (body: BodyInit) => new Request('https://app.test', { method: 'POST', body, headers: { 'content-length': '1' } })
  const bytes = new Uint8Array([0xff, 0, 4])
  expect(await bodies.readUploadBytes(request(bytes), { maxBytes: 3 })).toEqual({ bytes, fields: {} })
  let cancelled = false
  const stream = new ReadableStream({
    pull(controller) { controller.enqueue(bytes) },
    cancel() { cancelled = true },
  })
  await expect(bodies.readUploadBytes(request(stream), { maxBytes: 4 })).rejects.toMatchObject({ status: 413 })
  expect(cancelled).toBe(true)
  expect(stream.locked).toBe(false)
  await expect(bodies.readUploadBytes(request(bytes), { maxBytes: 0 })).rejects.toThrow(RangeError)
})

test('parsed multipart uploads prefer the named field, keep only text and refuse oversized files before copying', async () => {
  let reads = 0
  const req = {
    headers: new Headers({ 'content-type': 'multipart/form-data; boundary=xyz', 'content-length': '800' }),
    formBody: { name: ['first', 'last'], nonText: 1, constructor: 'text' },
    file: (name: string) => name === 'avatar' ? { size: 2, async arrayBuffer() { reads++; return new Uint8Array([0, 255]).buffer } } : null,
  }
  expect(await bodies.readUploadBytes(req, { maxBytes: 2 })).toBeNull()
  const fileFields = ['photo', 'avatar']
  await expect(bodies.readUploadBytes(req, { fileFields, maxBytes: 1 })).rejects.toMatchObject({ status: 413 })
  expect(reads).toBe(0)
  const upload = await bodies.readUploadBytes(req, { fileFields, maxBytes: 2 })
  expect(upload?.bytes).toEqual(new Uint8Array([0, 255]))
  expect(Object.entries(upload!.fields)).toEqual([['name', 'last'], ['constructor', 'text']])
  expect(Object.getPrototypeOf(upload!.fields)).toBeNull()
})
