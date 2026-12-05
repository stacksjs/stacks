import { describe, expect, it } from 'bun:test'
import {
  buildSrcset,
  createImageTransformHandler,
  imageResponseHeaders,
  negotiateImageVariant,
  renderLqipSvgDataUri,
  renderPictureHtml,
  resolveImageSource,
  signedImageUrl,
  signImageTransform,
  verifyImageTransform,
  verifyImageTransformDetailed,
} from '../src/index'
import type { ImageManifest, ImageVariant } from '../src/index'

describe('image — signed transform URL signing, tampering, bounds, ETag 304 & HEAD', () => {
  const secret = 'test-signing-secret-1234567890'
  const fixedNow = 1_700_000_000_000
  const futureExpires = Math.floor(fixedNow / 1000) + 3600

  it('signs canonically regardless of param key order and rejects tampering or expiry', () => {
    const s1 = signImageTransform('photos/hero.jpg', futureExpires, secret, { w: 800, q: 80, format: 'webp' })
    const s2 = signImageTransform('photos/hero.jpg', futureExpires, secret, { format: 'webp', q: 80, w: 800 })
    expect(s1).toBe(s2)

    expect(verifyImageTransform('photos/hero.jpg', futureExpires, s1, secret, { now: fixedNow, params: { w: 800, q: 80, format: 'webp' } })).toBe(true)
    // Tampered width
    expect(verifyImageTransformDetailed('photos/hero.jpg', futureExpires, s1, secret, { now: fixedNow, params: { w: 801, q: 80, format: 'webp' } })).toEqual({ valid: false, reason: 'invalid' })
    // Tampered secret
    expect(verifyImageTransformDetailed('photos/hero.jpg', futureExpires, s1, 'wrong-secret', { now: fixedNow, params: { w: 800, q: 80, format: 'webp' } })).toEqual({ valid: false, reason: 'invalid' })
    // Expired boundary (expires * 1000 === now is expired)
    expect(verifyImageTransformDetailed('photos/hero.jpg', futureExpires, s1, secret, { now: futureExpires * 1000, params: { w: 800, q: 80, format: 'webp' } })).toEqual({ valid: false, reason: 'expired' })
    // Missing signature or non-integer expires
    expect(verifyImageTransformDetailed('photos/hero.jpg', futureExpires, '', secret)).toEqual({ valid: false, reason: 'missing' })
    expect(verifyImageTransformDetailed('photos/hero.jpg', 12.5, s1, secret)).toEqual({ valid: false, reason: 'missing' })
  })

  it('validates parameter bounds and path errors in signedImageUrl', () => {
    expect(() => signedImageUrl('', {}, { secret })).toThrow(TypeError)
    expect(() => signedImageUrl('a.jpg', { w: 0 }, { secret })).toThrow(TypeError)
    expect(() => signedImageUrl('a.jpg', { w: 16_385 }, { secret })).toThrow(TypeError)
    expect(() => signedImageUrl('a.jpg', { h: 100.5 }, { secret })).toThrow(TypeError)
    expect(() => signedImageUrl('a.jpg', { q: 0 }, { secret })).toThrow(TypeError)
    expect(() => signedImageUrl('a.jpg', { q: 101 }, { secret })).toThrow(TypeError)
    expect(() => signedImageUrl('a.jpg', { dpr: 0 }, { secret })).toThrow(TypeError)
    expect(() => signedImageUrl('a.jpg', { dpr: 9 }, { secret })).toThrow(TypeError)
    expect(() => signedImageUrl('a.jpg', { format: 'gif' as never }, { secret })).toThrow(TypeError)
    expect(() => signedImageUrl('a.jpg', { fit: 'stretch' as never }, { secret })).toThrow(TypeError)
    expect(() => signedImageUrl('a.jpg', {}, { secret, expiresInSeconds: 0 })).toThrow(RangeError)

    // Preserves non-duplicated prefix when baseUrl already ends with prefix
    const url = signedImageUrl('/dir/my photo.jpg', { w: 640 }, {
      secret,
      baseUrl: 'https://cdn.example.com/_img/',
      prefix: '/_img',
      now: fixedNow,
    })
    expect(url.startsWith('https://cdn.example.com/_img/dir/my%20photo.jpg?')).toBe(true)
  })

  it('enforces method, path traversal, signature, expiry, dimension clamping, ETag 304, and HEAD in handler', async () => {
    let seenParams: Record<string, unknown> | undefined
    const handler = createImageTransformHandler({
      secret,
      maxWidth: 1000,
      maxHeight: 800,
      now: () => fixedNow,
      resolveSource: async (path) => path === 'missing.jpg' ? null : new Uint8Array([1, 2, 3, 4]),
      transform: async (_src, params) => {
        seenParams = { ...params }
        return { bytes: new Uint8Array([9, 8, 7]), format: params.format ?? 'webp', width: params.w ?? 100, height: params.h ?? 50 }
      },
    })

    // 405 Method Not Allowed
    const postRes = await handler(new Request('https://example.com/_img/a.jpg', { method: 'POST' }))
    expect(postRes.status).toBe(405)
    expect(postRes.headers.get('Allow')).toBe('GET, HEAD')

    // 400 Path traversal (raw .., encoded %2e%2e, double slash, wrong prefix)
    for (const badPath of ['/_img/../etc/passwd', '/_img/%2e%2e/secret.jpg', '/_img/a//b.jpg', '/other/a.jpg', '/_img/%2f/a.jpg']) {
      const res = await handler(new Request(`https://example.com${badPath}`))
      expect(res.status).toBe(400)
    }

    // 403 missing/bad signature
    expect((await handler(new Request('https://example.com/_img/a.jpg'))).status).toBe(403)
    expect((await handler(new Request(`https://example.com/_img/a.jpg?expires=${futureExpires}&sig=bad`))).status).toBe(403)

    // 410 expired
    const expiredUrl = signedImageUrl('a.jpg', { w: 400 }, { secret, expires: Math.floor(fixedNow / 1000) - 10, baseUrl: 'https://example.com' })
    expect((await handler(new Request(expiredUrl))).status).toBe(410)

    // 404 missing source
    const missingUrl = signedImageUrl('missing.jpg', { w: 400 }, { secret, now: fixedNow, baseUrl: 'https://example.com' })
    expect((await handler(new Request(missingUrl))).status).toBe(404)

    // Valid GET clamps w*dpr and h*dpr to maxWidth/maxHeight
    const clampedUrl = signedImageUrl('photo.jpg', { w: 800, h: 600, dpr: 2, format: 'avif' }, { secret, now: fixedNow, baseUrl: 'https://example.com' })
    const okRes = await handler(new Request(clampedUrl))
    expect(okRes.status).toBe(200)
    expect(seenParams?.w).toBe(1000)
    expect(seenParams?.h).toBe(800)
    expect(okRes.headers.get('Content-Type')).toBe('image/avif')
    expect(okRes.headers.get('Vary')).toBe('Accept')
    const etag = okRes.headers.get('ETag')!
    expect(etag).toMatch(/^"[a-f0-9]{32}"$/)

    // 304 Not Modified with matching ETag and wildcard *
    const notMod = await handler(new Request(clampedUrl, { headers: { 'If-None-Match': `W/"other", ${etag}` } }))
    expect(notMod.status).toBe(304)
    expect(await notMod.text()).toBe('')

    const wildcardNotMod = await handler(new Request(clampedUrl, { headers: { 'If-None-Match': '*' } }))
    expect(wildcardNotMod.status).toBe(304)

    // HEAD returns 200 with Content-Length but empty body
    const headRes = await handler(new Request(clampedUrl, { method: 'HEAD' }))
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get('Content-Length')).toBe('3')
    expect((await headRes.arrayBuffer()).byteLength).toBe(0)
  })
})

describe('image — Accept negotiation, resolveImageSource, responsive srcset & LQIP fallbacks', () => {
  const variants: ImageVariant[] = [
    { width: 480, height: 320, bytes: 1000, format: 'avif', mimeType: 'image/avif', path: '/a-480.avif', url: '/img/a-480.avif', cacheKey: 'k1' },
    { width: 480, height: 320, bytes: 1200, format: 'webp', mimeType: 'image/webp', path: '/a-480.webp', url: '/img/a-480.webp', cacheKey: 'k2' },
    { width: 480, height: 320, bytes: 1500, format: 'jpeg', mimeType: 'image/jpeg', path: '/a-480.jpg', url: '/img/a-480.jpg', cacheKey: 'k3' },
    { width: 1280, height: 853, bytes: 3000, format: 'avif', mimeType: 'image/avif', path: '/a-1280.avif', url: '/img/a-1280.avif', cacheKey: 'k4' },
    { width: 1280, height: 853, bytes: 4500, format: 'jpeg', mimeType: 'image/jpeg', path: '/a-1280.jpg', url: '/img/a-1280.jpg', cacheKey: 'k5' },
  ]

  it('negotiates format by Accept q-values and selects smallest width >= target (or largest fallback)', () => {
    // Highest q wins
    expect(negotiateImageVariant(variants, 'image/webp;q=0.9, image/avif;q=0.8', 400)?.format).toBe('webp')
    // Requested width larger than all variants picks largest available
    expect(negotiateImageVariant(variants, 'image/avif, image/jpeg;q=0.5', 5000)?.width).toBe(1280)
    // Incompatible Accept returns undefined
    expect(negotiateImageVariant(variants, 'application/json', 480)).toBeUndefined()
    // Empty variants returns undefined
    expect(negotiateImageVariant([], '*/*', 480)).toBeUndefined()

    const hdrs = imageResponseHeaders(variants[0]!)
    expect(hdrs['ETag']).toBe('"k1"')
    expect(hdrs['Vary']).toBe('Accept')
  })

  it('guards resolveImageSource against traversal and NUL bytes', () => {
    expect(() => resolveImageSource('../outside.png', '/tmp/root')).toThrow(/stay inside/)
    expect(() => resolveImageSource('a\0b.png', '/tmp/root')).toThrow(/stay inside/)
    expect(resolveImageSource('sub/img.png', '/tmp/root')).toBe('/tmp/root/sub/img.png')
  })

  it('sorts srcset entries across array, manifest, and record inputs and handles empty/missing descriptors', () => {
    expect(buildSrcset([
      { url: '/lg.jpg', width: 1200 },
      { url: '', width: 100 },
      { url: '/sm.jpg', width: 400 },
      { url: '/raw.jpg' },
    ])).toBe('/sm.jpg 400w, /lg.jpg 1200w, /raw.jpg')

    expect(buildSrcset({ '2x': '/hi.png', '1x': '/lo.png', '1280': '/wide.png', '480': '/narrow.png' }))
      .toBe('/lo.png 1x, /hi.png 2x, /narrow.png 480w, /wide.png 1280w')

    expect(buildSrcset([])).toBe('')
  })

  it('renders fallback LQIP SVGs for invalid/empty/hex/data-URI placeholders and escapes <picture> attributes', () => {
    expect(renderLqipSvgDataUri('data:image/png;base64,AA==')).toBe('data:image/png;base64,AA==')

    const hexSvg = decodeURIComponent(renderLqipSvgDataUri('#112233', 64, 32))
    expect(hexSvg).toContain('fill="#112233"')
    expect(hexSvg).toContain('viewBox="0 0 64 32"')

    const invalidSvg = decodeURIComponent(renderLqipSvgDataUri('not-valid-splathash', 0, -5))
    expect(invalidSvg).toContain('fill="#e5e7eb"')
    expect(invalidSvg).toContain('viewBox="0 0 32 32"')

    expect(renderLqipSvgDataUri(new Uint8Array(0))).toContain('data:image/svg+xml;charset=utf-8,')

    const manifest: ImageManifest = {
      source: { width: 1280, height: 853, hash: 'h' },
      variants,
      placeholder: '#abcdef',
    }
    const html = renderPictureHtml({
      manifest,
      alt: 'Hero "quote" <tag> & more',
      sizes: '(max-width: 600px) 100vw, 50vw',
      className: 'pic-wrap',
      lqip: true,
      fetchPriority: 'high',
    })
    expect(html).toContain('alt="Hero &quot;quote&quot; &lt;tag&gt; &amp; more"')
    expect(html).toContain('type="image/avif"')
    expect(html).toContain('type="image/webp"')
    expect(html).toContain('fetchpriority="high"')
    expect(html).toContain('background-image:url(')

    expect(() => renderPictureHtml({
      manifest: { source: { width: 10, height: 10, hash: 'x' }, variants: [], placeholder: '' },
      alt: 'empty',
    })).toThrow(/empty ImageManifest/)
  })
})
