import { Buffer } from 'node:buffer'
import { expect, test } from 'bun:test'
import { readJsonBody, readTextBody } from '../src/body'
import { createStacksRouter } from '../src/stacks-router'

const request = (body: BodyInit, headers: Record<string, string> = {}) => new Request('https://example.com', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body })
test('bounded JSON handles UTF-8 and refuses malformed input and media types', async () => {
  expect(await readJsonBody(request('{"name":"é"}'))).toEqual({ name: 'é' })
  await expect(readJsonBody(request('{'))).rejects.toMatchObject({ status: 400 })
  await expect(readJsonBody(request('{}', { 'Content-Type': 'text/plain' }))).rejects.toMatchObject({ status: 415 })
  await expect(readJsonBody(request('{}', { 'Content-Length': '900' }), 20)).rejects.toMatchObject({ status: 413 })
  await expect(readJsonBody(request(new Uint8Array([0xff])))).rejects.toMatchObject({ status: 400 })
})
test('counts streamed bytes when Content-Length is missing or dishonest', async () => {
  let cancelled = false
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(8)) },
    cancel() { cancelled = true },
  })
  await expect(readJsonBody(request(body, { 'Content-Length': '1' }), 10)).rejects.toMatchObject({ status: 413 })
  expect(cancelled).toBe(true)
})

test('bounded form reads count bytes without trusting Content-Length', async () => {
  expect(await readTextBody(request('grant_type=refresh_token', { 'Content-Type': 'application/x-www-form-urlencoded' }), 100)).toBe('grant_type=refresh_token')
  await expect(readTextBody(request('é'.repeat(10), { 'Content-Length': '1' }), 10)).rejects.toMatchObject({ status: 413 })
})

test('strict JSON bodies refuse duplicate object keys instead of discarding an earlier value', async () => {
  await expect(readJsonBody(request('{"decision":"decline","decision":"accept"}'), 8192, { rejectDuplicateKeys: true })).rejects.toMatchObject({ status: 400 })
  await expect(readJsonBody(request(String.raw`{"packet":[{"recipient":1,"\u0072ecipient":2}]}`), 8192, { rejectDuplicateKeys: true })).rejects.toMatchObject({ status: 400 })
  expect(await readJsonBody(request('{"decision":"decline","decision":"accept"}'))).toEqual({ decision: 'accept' })
  expect(await readJsonBody(request('{"decision":"decline","decision":"accept"}'), 8192, { rejectDuplicateKeys: false })).toEqual({ decision: 'accept' })
})

test('readTextBody and readJsonBody reuse _rawBody when router already parsed JSON', async () => {
  const router = createStacksRouter({ autoDiscoverRoutes: false })
  const wireBody = '{ "event":  "lock.unlock", "actor": "é" }'
  let capturedWithLength = ''
  let capturedStreamed = ''

  router.post('/api/webhook/known-length', async (req) => {
    capturedWithLength = await readTextBody(req as unknown as Request, 512_000)
    return Response.json({ ok: true })
  }).skipCsrf()
  router.post('/api/webhook/streamed', async (req) => {
    capturedStreamed = await readTextBody(req as unknown as Request, 512_000)
    return Response.json({ ok: true })
  }).skipCsrf()
  router.post('/api/webhook/small-cap', async (req) => {
    try {
      await readTextBody(req as unknown as Request, 8)
      return Response.json({ ok: true })
    }
    catch (err: any) {
      return Response.json({ error: err?.message }, { status: err?.status ?? 500 })
    }
  }).skipCsrf()

  const resKnown = await router.handleRequest(new Request('http://localhost/api/webhook/known-length', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(wireBody, 'utf-8')) },
    body: wireBody,
  }))
  expect(resKnown.status).toBe(200)
  expect(capturedWithLength).toBe(wireBody)

  const resStreamed = await router.handleRequest(new Request('http://localhost/api/webhook/streamed', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: wireBody,
  }))
  expect(resStreamed.status).toBe(200)
  expect(capturedStreamed).toBe(wireBody)

  const resTooLarge = await router.handleRequest(new Request('http://localhost/api/webhook/small-cap', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"big":"ééééé"}',
  }))
  expect(resTooLarge.status).toBe(413)
})

test('multipart form ignores empty unnamed file inputs so request.hasFile() matches Laravel', async () => {
  const router = createStacksRouter({ autoDiscoverRoutes: false })
  let observed: { hasEmpty: boolean, emptyFile: unknown, hasPhoto: boolean, photoName: string | null } | null = null

  router.post('/api/upload-test', async (req) => {
    const photo = req.file('photo')
    observed = {
      hasEmpty: req.hasFile('optional_file'),
      emptyFile: req.file('optional_file'),
      hasPhoto: req.hasFile('photo'),
      photoName: photo?.name ?? null,
    }
    return Response.json({ ok: true })
  }).skipCsrf()

  const fd = new FormData()
  fd.append('optional_file', new File([], '', { type: 'application/octet-stream' }))
  fd.append('photo', new File([new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0])], 'field.jpg', { type: 'image/jpeg' }))

  const res = await router.handleRequest(new Request('http://localhost/api/upload-test', {
    method: 'POST',
    body: fd,
  }))
  expect(res.status).toBe(200)
  expect(observed).toEqual({
    hasEmpty: false,
    emptyFile: null,
    hasPhoto: true,
    photoName: 'field.jpg',
  })
})
