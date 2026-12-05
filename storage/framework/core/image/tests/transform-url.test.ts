import { describe, expect, test } from 'bun:test'
import { createImageData, encode } from 'ts-images'
import {
  createImageTransformHandler,
  signedImageUrl,
  signImageTransform,
  verifyImageTransform,
} from '../src'

describe('signed image transform URLs & HTTP handler', () => {
  const secret = 'test-signing-secret-key'

  test('signImageTransform / verifyImageTransform preserve 3-arg legacy behavior', () => {
    const expires = Math.floor(Date.now() / 1000) + 120
    const sig = signImageTransform('/hero.png', expires, secret)
    expect(verifyImageTransform('/hero.png', expires, sig, secret)).toBe(true)
    expect(verifyImageTransform('/hero.png', expires, sig, 'wrong-secret')).toBe(false)
    expect(verifyImageTransform('/other.png', expires, sig, secret)).toBe(false)
    expect(verifyImageTransform('/hero.png', expires, sig, secret, (expires + 1) * 1000)).toBe(false)
  })

  test('canonically signs transform parameters regardless of key order', () => {
    const expires = Math.floor(Date.now() / 1000) + 300
    const sigA = signImageTransform('photos/cat.jpg', expires, secret, { w: 800, format: 'webp', q: 80, dpr: 2, fit: 'cover', h: 600 })
    const sigB = signImageTransform('photos/cat.jpg', expires, secret, { dpr: 2, h: 600, q: 80, fit: 'cover', format: 'webp', w: 800 })
    expect(sigA).toBe(sigB)

    expect(verifyImageTransform('photos/cat.jpg', expires, sigA, secret, { params: { w: 800, h: 600, fit: 'cover', format: 'webp', q: 80, dpr: 2 } })).toBe(true)
    // Tampering with any transform param invalidates the signature
    expect(verifyImageTransform('photos/cat.jpg', expires, sigA, secret, { params: { w: 1600, h: 600, fit: 'cover', format: 'webp', q: 80, dpr: 2 } })).toBe(false)
    expect(verifyImageTransform('photos/cat.jpg', expires, sigA, secret, { params: { w: 800, h: 600, fit: 'cover', format: 'avif', q: 80, dpr: 2 } })).toBe(false)
  })

  test('signedImageUrl builds properly encoded signed URLs', () => {
    const now = 1_700_000_000_000
    const url = signedImageUrl('gallery/my photo.jpg', { w: 800, format: 'webp', q: 80 }, {
      secret,
      expiresInSeconds: 600,
      now,
    })

    expect(url).toStartWith('/_img/gallery/my%20photo.jpg?')
    const parsed = new URL(url, 'https://example.test')
    expect(parsed.searchParams.get('w')).toBe('800')
    expect(parsed.searchParams.get('format')).toBe('webp')
    expect(parsed.searchParams.get('q')).toBe('80')
    expect(parsed.searchParams.get('expires')).toBe(String(Math.floor(now / 1000) + 600))
    expect(parsed.searchParams.get('sig')).toBeTruthy()

    const withBase = signedImageUrl('/hero.png', { w: 400 }, {
      baseUrl: 'https://cdn.example.com',
      secret,
      expiresInSeconds: 60,
      now,
    })
    expect(withBase).toStartWith('https://cdn.example.com/_img/hero.png?')
  })

  test('createImageTransformHandler verifies signatures, guards traversal, clamps dimensions, and returns ETag/Cache-Control', async () => {
    const sourceImg = createImageData(32, 16)
    for (let i = 0; i < sourceImg.data.length; i += 4) {
      sourceImg.data[i] = 120
      sourceImg.data[i + 1] = 180
      sourceImg.data[i + 2] = 240
      sourceImg.data[i + 3] = 255
    }
    const sourcePng = await encode(sourceImg, 'png')

    let receivedParams: Record<string, unknown> | undefined
    const now = 1_700_000_000_000

    const handler = createImageTransformHandler({
      secret,
      maxWidth: 20,
      maxHeight: 12,
      now: () => now,
      resolveSource: (path) => (path === 'photos/hero.png' ? sourcePng : null),
      transform: async (bytes, params) => {
        receivedParams = { ...params }
        // Run real encode for webp/png
        const out = await encode(sourceImg, params.format ?? 'webp', { quality: params.q })
        return { bytes: out, format: params.format ?? 'webp', width: params.w ?? 32, height: params.h ?? 16 }
      },
    })

    // Valid signed request with width/height exceeding maxWidth/maxHeight -> clamped
    const validUrl = signedImageUrl('photos/hero.png', { w: 100, h: 80, format: 'webp', q: 75 }, {
      baseUrl: 'https://app.test',
      secret,
      expiresInSeconds: 300,
      now,
    })
    const res = await handler(new Request(validUrl))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/webp')
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(res.headers.get('etag')).toMatch(/^"[0-9a-f]+"$/)
    expect(receivedParams).toMatchObject({ w: 20, h: 12, format: 'webp', q: 75 })

    // Conditional 304 via If-None-Match
    const etag = res.headers.get('etag')!
    const notModified = await handler(new Request(validUrl, { headers: { 'If-None-Match': etag } }))
    expect(notModified.status).toBe(304)

    // HEAD returns empty body with headers
    const headRes = await handler(new Request(validUrl, { method: 'HEAD' }))
    expect(headRes.status).toBe(200)
    expect((await headRes.arrayBuffer()).byteLength).toBe(0)

    // Tampered query param -> 403
    const tampered = validUrl.replace('q=75', 'q=99')
    expect((await handler(new Request(tampered))).status).toBe(403)

    // Missing signature -> 403
    expect((await handler(new Request('https://app.test/_img/photos/hero.png?w=10'))).status).toBe(403)

    // Expired signed URL -> 410
    const expiredUrl = signedImageUrl('photos/hero.png', { w: 10 }, {
      baseUrl: 'https://app.test',
      secret,
      expires: Math.floor(now / 1000) - 5,
    })
    expect((await handler(new Request(expiredUrl))).status).toBe(410)

    // Path traversal attempts -> 400 (encoded slash, double-encoded .., backslash, prefix escape)
    expect((await handler(new Request('https://app.test/_img/../etc/passwd?expires=9999999999&sig=abc'))).status).toBe(400)
    expect((await handler(new Request('https://app.test/_img/photos/..%2fsecret.png?expires=9999999999&sig=abc'))).status).toBe(400)
    expect((await handler(new Request('https://app.test/_img/photos/%252e%252e/secret.png?expires=9999999999&sig=abc'))).status).toBe(400)
    expect((await handler(new Request('https://app.test/_img/photos/..%5csecret.png?expires=9999999999&sig=abc'))).status).toBe(400)

    // Missing source with valid signature -> 404
    const missingUrl = signedImageUrl('photos/missing.png', { w: 10 }, {
      baseUrl: 'https://app.test',
      secret,
      expiresInSeconds: 60,
      now,
    })
    expect((await handler(new Request(missingUrl))).status).toBe(404)

    // POST -> 405
    expect((await handler(new Request(validUrl, { method: 'POST' }))).status).toBe(405)
  })
})
