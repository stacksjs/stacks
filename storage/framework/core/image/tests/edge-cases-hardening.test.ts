import type { ImageManifest } from '../src/index'
import { describe, expect, it } from 'bun:test'
import { renderLqipSvgDataUri, renderPictureHtml } from '../src/responsive'
import { createImageTransformHandler, signedImageUrl } from '../src/transform-url'
import { detectUploadImageFormat, sanitizeImageUpload } from '../src/upload'

describe('@stacksjs/image Round 2 hardening', () => {
  it('detects JPEG, PNG, WebP, GIF87a/89a, and AVIF ISO-BMFF magic headers and rejects truncated/unknown bytes', () => {
    expect(detectUploadImageFormat(new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0]))).toBe('jpeg')
    expect(detectUploadImageFormat(new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))).toBe('png')
    expect(detectUploadImageFormat(new TextEncoder().encode('RIFF\x00\x00\x00\x00WEBP'))).toBe('webp')
    expect(detectUploadImageFormat(new TextEncoder().encode('GIF87a'))).toBe('gif')
    expect(detectUploadImageFormat(new TextEncoder().encode('GIF89a'))).toBe('gif')

    // AVIF via major brand `avif` and via compatible brand list (`mif1` + `avif`)
    const avifMajor = new Uint8Array(16)
    new DataView(avifMajor.buffer).setUint32(0, 16)
    avifMajor.set(new TextEncoder().encode('ftypavif'), 4)
    expect(detectUploadImageFormat(avifMajor)).toBe('avif')

    const avifCompat = new Uint8Array(24)
    new DataView(avifCompat.buffer).setUint32(0, 24)
    avifCompat.set(new TextEncoder().encode('ftypmif1'), 4)
    avifCompat.set(new TextEncoder().encode('avis'), 20)
    expect(detectUploadImageFormat(avifCompat)).toBe('avif')

    // Truncated / non-image bytes return null
    expect(detectUploadImageFormat(new Uint8Array(0))).toBeNull()
    expect(detectUploadImageFormat(new Uint8Array([0xFF, 0xD8]))).toBeNull()
    expect(detectUploadImageFormat(new TextEncoder().encode('<svg></svg>'))).toBeNull()
    expect(detectUploadImageFormat(new TextEncoder().encode('RIFF\x00\x00\x00\x00WAVE'))).toBeNull()
  })

  it('validates sanitizeImageUpload option bounds before decoding', async () => {
    const dummy = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    await expect(sanitizeImageUpload(new Uint8Array(0))).rejects.toThrow(RangeError)
    await expect(sanitizeImageUpload(dummy, { maxBytes: 0 })).rejects.toThrow(RangeError)
    await expect(sanitizeImageUpload(dummy, { maxPixels: Number.NaN })).rejects.toThrow(RangeError)
    await expect(sanitizeImageUpload(dummy, { maxDimension: 0 })).rejects.toThrow(RangeError)
    await expect(sanitizeImageUpload(dummy, { quality: 0 })).rejects.toThrow(RangeError)
    await expect(sanitizeImageUpload(dummy, { quality: 101 })).rejects.toThrow(RangeError)
    await expect(sanitizeImageUpload(dummy, { format: 'bmp' as 'png' })).rejects.toThrow(TypeError)
    await expect(sanitizeImageUpload(dummy, { thumbnail: { maxDimension: -10 } })).rejects.toThrow(RangeError)
  })

  it('guards renderLqipSvgDataUri and renderPictureHtml against Infinity/NaN dimensions and CSS url() injection', () => {
    const infSvg = decodeURIComponent(renderLqipSvgDataUri('#112233', Number.POSITIVE_INFINITY, Number.NaN))
    expect(infSvg).toContain('viewBox="0 0 32 32"')
    expect(infSvg).not.toContain('Infinity')
    expect(infSvg).not.toContain('NaN')

    // Malicious data:image/ string with single-quote breakout is refused and replaced with safe fallback SVG
    const malicious = `data:image/svg+xml,');background:url('https://evil.test/steal`
    const safeFromLqip = renderLqipSvgDataUri(malicious, 16, 16)
    expect(safeFromLqip).not.toContain('evil.test')
    expect(safeFromLqip).toContain('data:image/svg+xml;charset=utf-8,')

    const manifest: ImageManifest = {
      source: { width: Number.POSITIVE_INFINITY, height: Number.NaN, hash: 'h' },
      variants: [
        { width: 640, height: 480, bytes: 1000, format: 'jpeg', mimeType: 'image/jpeg', path: '/a.jpg', url: '/img/a.jpg', cacheKey: 'k' },
      ],
      placeholder: malicious,
    }
    const html = renderPictureHtml({
      manifest,
      alt: 'Photo',
      lqip: malicious,
    })
    expect(html).not.toContain('evil.test')
    expect(html).not.toContain('width="Infinity"')
    expect(html).not.toContain('height="NaN"')
  })

  it('rejects trailing garbage in float query params (e.g. dpr=2px) with HTTP 400', async () => {
    const secret = 'hardening-img-secret'
    const now = 1_700_000_000_000
    const handler = createImageTransformHandler({
      secret,
      now: () => now,
      resolveSource: async () => new Uint8Array([1, 2, 3]),
      transform: async () => ({ bytes: new Uint8Array([1]), format: 'webp' }),
    })

    const valid = new URL(signedImageUrl('pic.jpg', { w: 400, dpr: 2 }, { secret, now, baseUrl: 'https://example.com' }))
    valid.searchParams.set('dpr', '2px')
    const res = await handler(new Request(valid.toString()))
    expect(res.status).toBe(400)
  })
})
