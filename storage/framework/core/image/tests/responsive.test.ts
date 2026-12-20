import type { ImageManifest } from '../src'
import { describe, expect, test } from 'bun:test'
import { createImageData, imageToSplatHash } from 'ts-images'
import { buildSrcset, renderLqipSvgDataUri, renderPictureHtml } from '../src'

function sampleManifest(): ImageManifest {
  const img = createImageData(16, 9)
  for (let i = 0; i < img.data.length; i += 4) {
    img.data[i] = 40
    img.data[i + 1] = 120
    img.data[i + 2] = 200
    img.data[i + 3] = 255
  }
  const placeholder = Buffer.from(imageToSplatHash(img)).toString('base64url')
  return {
    source: { width: 1600, height: 900, hash: 'abc123' },
    placeholder,
    variants: [
      { width: 480, height: 270, bytes: 5000, format: 'avif', mimeType: 'image/avif', path: '/a480.avif', url: '/img-480.avif', cacheKey: 'k1' },
      { width: 960, height: 540, bytes: 9000, format: 'avif', mimeType: 'image/avif', path: '/a960.avif', url: '/img-960.avif', cacheKey: 'k2' },
      { width: 480, height: 270, bytes: 6000, format: 'webp', mimeType: 'image/webp', path: '/w480.webp', url: '/img-480.webp', cacheKey: 'k3' },
      { width: 960, height: 540, bytes: 11000, format: 'webp', mimeType: 'image/webp', path: '/w960.webp', url: '/img-960.webp', cacheKey: 'k4' },
      { width: 480, height: 270, bytes: 8000, format: 'jpeg', mimeType: 'image/jpeg', path: '/j480.jpg', url: '/img-480.jpg', cacheKey: 'k5' },
      { width: 960, height: 540, bytes: 15000, format: 'jpeg', mimeType: 'image/jpeg', path: '/j960.jpg', url: '/img-960.jpg', cacheKey: 'k6' },
    ],
  }
}

describe('responsive HTML & LQIP helpers', () => {
  test('buildSrcset accepts manifests, variant arrays, descriptor entries, and width maps', () => {
    const manifest = sampleManifest()
    expect(buildSrcset(manifest, 'webp')).toBe('/img-480.webp 480w, /img-960.webp 960w')
    expect(buildSrcset([
      { url: '/big.jpg', width: 1200 },
      { url: '/small.jpg', width: 400 },
    ])).toBe('/small.jpg 400w, /big.jpg 1200w')
    expect(buildSrcset({ 800: '/a.webp', 400: '/b.webp' })).toBe('/b.webp 400w, /a.webp 800w')
    expect(buildSrcset({ '1x': '/a.png', '2x': '/a@2x.png' })).toBe('/a.png 1x, /a@2x.png 2x')
  })

  test('renderLqipSvgDataUri generates an inline blurred SVG data URI from SplatHash', () => {
    const manifest = sampleManifest()
    const uri = renderLqipSvgDataUri(manifest.placeholder, 1600, 900)
    expect(uri).toStartWith('data:image/svg+xml;charset=utf-8,')
    const decoded = decodeURIComponent(uri.slice('data:image/svg+xml;charset=utf-8,'.length))
    expect(decoded).toContain('viewBox="0 0 1600 900"')
    expect(decoded).toContain('<feGaussianBlur')
    expect(decoded).toContain('<rect')

    // Passes through existing data URIs unchanged
    const existing = 'data:image/svg+xml;base64,PHN2Zy8+'
    expect(renderLqipSvgDataUri(existing)).toBe(existing)

    // Gracefully falls back for hex color or invalid placeholder
    const hexUri = renderLqipSvgDataUri('#112233', 100, 50)
    expect(decodeURIComponent(hexUri)).toContain('fill="#112233"')
  })

  test('renderPictureHtml emits <picture>, ordered <source> tags, escaped attributes, and optional LQIP', () => {
    const manifest = sampleManifest()
    const html = renderPictureHtml({
      manifest,
      alt: 'Hero "Sunset" & <Ocean>',
      sizes: '(max-width: 768px) 100vw, 960px',
      className: 'hero-picture',
      loading: 'eager',
      decoding: 'sync',
      lqip: true,
    })

    // The real blurred placeholder, not the flat gray fallback the CSS check
    // swapped in while the URI still held the filter's parentheses.
    expect(decodeURIComponent(html)).toContain('feGaussianBlur')
    expect(html).toStartWith('<picture class="hero-picture">')
    expect(html).toEndWith('</picture>')
    const avifIndex = html.indexOf('type="image/avif"')
    const webpIndex = html.indexOf('type="image/webp"')
    const imgIndex = html.indexOf('<img ')
    expect(avifIndex).toBeGreaterThan(0)
    expect(webpIndex).toBeGreaterThan(avifIndex)
    expect(imgIndex).toBeGreaterThan(webpIndex)
    expect(html).toContain('src="/img-960.jpg"')
    expect(html).toContain('alt="Hero &quot;Sunset&quot; &amp; &lt;Ocean&gt;"')
    expect(html).toContain('width="1600" height="900"')
    expect(html).toContain('loading="eager" decoding="sync"')
    expect(html).toContain('background-image:url(\'data:image/svg+xml;charset=utf-8,')
  })
})
