import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { createImageData, encode } from 'ts-images'
import {
  createImageTransformHandler,
  renderOnDemandSocialCard,
  signedImageUrl,
} from '../src'
import { requireContainedProjectFile } from '../src/theme'

const savedSecrets = {
  IMAGE_SIGNING_SECRET: process.env.IMAGE_SIGNING_SECRET,
  IMAGE_TRANSFORM_SECRET: process.env.IMAGE_TRANSFORM_SECRET,
  APP_KEY: process.env.APP_KEY,
}

afterEach(() => {
  for (const [k, v] of Object.entries(savedSecrets)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

/** Build a tiny PNG header claiming huge width/height (decompression bomb) without allocating pixels. */
function makeHugeDimensionPngHeader(width: number, height: number): Uint8Array {
  // 8-byte PNG signature + 25-byte IHDR chunk
  const buf = new Uint8Array(33)
  buf.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A], 0)
  const view = new DataView(buf.buffer)
  view.setUint32(8, 13, false) // IHDR length
  buf.set([0x49, 0x48, 0x44, 0x52], 12) // "IHDR"
  view.setUint32(16, width, false)
  view.setUint32(20, height, false)
  buf[24] = 8 // bit depth
  buf[25] = 6 // RGBA
  return buf
}

describe('Round 7 — /_img/* transform handler hardening', () => {
  const secret = 'r7-image-signing-secret'

  test('enforces maxSourceBytes before reading/decoding and maxSourcePixels before decode()', async () => {
    const now = 1_800_000_000_000
    const tinyImg = createImageData(4, 4)
    const tinyPng = await encode(tinyImg, 'png')

    // 1. Oversized Uint8Array source -> 413
    const byteHandler = createImageTransformHandler({
      secret,
      maxSourceBytes: 64,
      now: () => now,
      resolveSource: () => new Uint8Array(128),
    })
    const url1 = signedImageUrl('big.png', { w: 10 }, { baseUrl: 'https://app.test', secret, now })
    const res1 = await byteHandler(new Request(url1))
    expect(res1.status).toBe(413)
    expect(res1.headers.get('x-content-type-options')).toBe('nosniff')

    // 2. Oversized file on disk checked via stat() before readFile -> 413
    const dir = mkdtempSync(join(tmpdir(), 'stacks-r7-img-'))
    try {
      const bigFile = join(dir, 'big.png')
      writeFileSync(bigFile, new Uint8Array(200))
      const fileHandler = createImageTransformHandler({
        secret,
        maxSourceBytes: 64,
        now: () => now,
        resolveSource: () => bigFile,
      })
      const res2 = await fileHandler(new Request(url1))
      expect(res2.status).toBe(413)
      expect(res2.headers.get('x-content-type-options')).toBe('nosniff')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }

    // 3. Decompression bomb header (10,000 x 10,000 = 100M pixels > 40M) rejected BEFORE decode -> 413
    const bombPng = makeHugeDimensionPngHeader(10_000, 10_000)
    const bombHandler = createImageTransformHandler({
      secret,
      maxSourcePixels: 40_000_000,
      now: () => now,
      resolveSource: () => bombPng,
    })
    const bombUrl = signedImageUrl('bomb.png', { w: 100, format: 'png' }, { baseUrl: 'https://app.test', secret, now })
    const bombRes = await bombHandler(new Request(bombUrl))
    expect(bombRes.status).toBe(413)
    expect(bombRes.headers.get('x-content-type-options')).toBe('nosniff')

    // 4. Valid small PNG passes defaultTransformPipeline and emits X-Content-Type-Options: nosniff
    const okHandler = createImageTransformHandler({
      secret,
      now: () => now,
      resolveSource: () => tinyPng,
    })
    const okUrl = signedImageUrl('ok.png', { w: 4, format: 'png' }, { baseUrl: 'https://app.test', secret, now })
    const okRes = await okHandler(new Request(okUrl))
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(okRes.headers.get('content-type')).toBe('image/png')
  })

  test('rejects non-raster MIME types (SVG, HTML) with 415 and rejects control characters in image paths', async () => {
    const now = 1_800_000_000_000
    const svgHandler = createImageTransformHandler({
      secret,
      now: () => now,
      resolveSource: () => new Uint8Array([1, 2, 3]),
      transform: () => ({
        bytes: new TextEncoder().encode('<svg onload="alert(1)"/>'),
        mimeType: 'image/svg+xml',
      }),
    })
    const svgUrl = signedImageUrl('icon.png', { w: 32 }, { baseUrl: 'https://app.test', secret, now })
    const svgRes = await svgHandler(new Request(svgUrl))
    expect(svgRes.status).toBe(415)
    expect(svgRes.headers.get('x-content-type-options')).toBe('nosniff')

    const htmlHandler = createImageTransformHandler({
      secret,
      now: () => now,
      resolveSource: () => new Uint8Array([1, 2, 3]),
      transform: () => ({
        bytes: new TextEncoder().encode('<h1>xss</h1>'),
        mimeType: 'text/html; charset=utf-8',
      }),
    })
    const htmlRes = await htmlHandler(new Request(svgUrl))
    expect(htmlRes.status).toBe(415)

    // Control characters (\n, \r, \x00, \x7f) blocked in URL paths (prevents signing-payload delimiter injection)
    for (const badEncoded of ['a%0ab.png', 'a%0db.png', 'a%00b.png', 'a%7fb.png']) {
      const badRes = await svgHandler(new Request(`https://app.test/_img/${badEncoded}?expires=9999999999&sig=abc`))
      expect(badRes.status).toBe(400)
      expect(badRes.headers.get('x-content-type-options')).toBe('nosniff')
    }
    expect(() => signedImageUrl('bad\npath.png', {}, { secret })).toThrow(TypeError)
  })

  test('reconciles signing secret lookup order IMAGE_SIGNING_SECRET ?? IMAGE_TRANSFORM_SECRET ?? APP_KEY', () => {
    delete process.env.IMAGE_SIGNING_SECRET
    process.env.IMAGE_TRANSFORM_SECRET = 'transform-secret-value'
    process.env.APP_KEY = 'app-key-fallback-value'

    const u1 = signedImageUrl('hero.png', { w: 100 }, { now: 1_800_000_000_000 })
    const u1Explicit = signedImageUrl('hero.png', { w: 100 }, { now: 1_800_000_000_000, secret: 'transform-secret-value' })
    expect(u1).toBe(u1Explicit)

    process.env.IMAGE_SIGNING_SECRET = 'signing-secret-wins'
    const u2 = signedImageUrl('hero.png', { w: 100 }, { now: 1_800_000_000_000 })
    const u2Explicit = signedImageUrl('hero.png', { w: 100 }, { now: 1_800_000_000_000, secret: 'signing-secret-wins' })
    expect(u2).toBe(u2Explicit)
  })
})

describe('Round 7 — Social card foreground canonical root containment', () => {
  test('blocks traversal, external absolute paths, and symlink escapes for card.foreground', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'stacks-r7-social-'))
    const rootDir = join(baseDir, 'project')
    const outsideFile = join(baseDir, 'secret.png')
    const insideDir = join(rootDir, 'public')
    const insideFile = join(insideDir, 'shot.png')
    const symlinkEscape = join(insideDir, 'escape.png')

    try {
      const { mkdirSync } = await import('node:fs')
      mkdirSync(insideDir, { recursive: true })
      writeFileSync(outsideFile, new Uint8Array([1, 2, 3]))
      writeFileSync(insideFile, new Uint8Array([1, 2, 3]))
      symlinkSync(outsideFile, symlinkEscape)

      // Valid file inside root succeeds
      expect(requireContainedProjectFile('public/shot.png', rootDir, 'Product shot')).toContain('shot.png')

      // Traversal, external absolute path, null byte, and symlink escape all throw
      expect(() => requireContainedProjectFile('../secret.png', rootDir, 'Product shot')).toThrow(/within project root/i)
      expect(() => requireContainedProjectFile(outsideFile, rootDir, 'Product shot')).toThrow(/within project root/i)
      expect(() => requireContainedProjectFile('public/escape.png', rootDir, 'Product shot')).toThrow(/outside project root/i)
      expect(() => requireContainedProjectFile('public/shot.png\0.jpg', rootDir, 'Product shot')).toThrow(/invalid/i)

      // renderOnDemandSocialCard rejects escaping card.foreground
      await expect(
        renderOnDemandSocialCard(
          { social: { enabled: true } },
          { title: 'Test', foreground: '../secret.png' },
          rootDir,
        ),
      ).rejects.toThrow()
    }
    finally {
      rmSync(baseDir, { recursive: true, force: true })
    }
  })
})
