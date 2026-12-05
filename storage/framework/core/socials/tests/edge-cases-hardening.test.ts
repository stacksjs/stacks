import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'bun:test'
import {
  assertSafePublicHttpsUrl,
  consumeOAuthFlow,
  isSafeHandoffTarget,
  issueOAuthFlow,
  memoryOAuthFlowStore,
  PostImageError,
  readImageDimensions,
  rejectPostVideo,
  resolvePostImage,
  sniffImageType,
  socialHandoffFailureRedirect,
  useOAuthFlowStore,
  validatePostVideo,
} from '../src/index'
import { createS256Proof } from '../src/pkce'

afterEach(() => {
  useOAuthFlowStore(null)
})

describe('@stacksjs/socials Round 2 hardening', () => {
  it('sniffs image magic bytes, reads PNG/GIF/WebP (including 25-byte VP8L)/JPEG dimensions, and validates video rules', async () => {
    // Minimal 24-byte PNG header (16x8)
    const png = new Uint8Array(24)
    png.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A], 0)
    new DataView(png.buffer).setUint32(16, 16)
    new DataView(png.buffer).setUint32(20, 8)
    expect(sniffImageType(png)).toBe('image/png')
    expect(readImageDimensions(png)).toEqual({ width: 16, height: 8 })

    // Zero-dimension PNG returns undefined
    const zeroPng = new Uint8Array(png)
    new DataView(zeroPng.buffer).setUint32(16, 0)
    expect(readImageDimensions(zeroPng)).toBeUndefined()

    // Minimal 10-byte GIF89a header (320x240)
    const gif = new Uint8Array(10)
    gif.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0)
    new DataView(gif.buffer).setUint16(6, 320, true)
    new DataView(gif.buffer).setUint16(8, 240, true)
    expect(sniffImageType(gif)).toBe('image/gif')
    expect(readImageDimensions(gif)).toEqual({ width: 320, height: 240 })

    // Minimal 25-byte lossless WebP (VP8L) header (64x32): previously failed due to >= 30 guard
    const vp8l = new Uint8Array(25)
    vp8l.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
    vp8l.set([0x57, 0x45, 0x42, 0x50], 8) // WEBP
    vp8l.set([0x56, 0x50, 0x38, 0x4C], 12) // VP8L
    vp8l[20] = 0x2F // VP8L signature
    const packed = ((64 - 1) & 0x3FFF) | (((32 - 1) & 0x3FFF) << 14)
    new DataView(vp8l.buffer).setUint32(21, packed, true)
    expect(sniffImageType(vp8l)).toBe('image/webp')
    expect(readImageDimensions(vp8l)).toEqual({ width: 64, height: 32 })

    // Truncated/unknown bytes return null/undefined
    expect(sniffImageType(new Uint8Array([0x00, 0x01]))).toBeNull()
    expect(readImageDimensions(new Uint8Array([0xFF, 0xD8, 0xFF]))).toBeUndefined()

    // resolvePostImage throws PostImageError when remote fetch returns null
    await expect(resolvePostImage({ url: 'https://cdn.example.com/missing.png' }, async () => null))
      .rejects.toBeInstanceOf(PostImageError)
    expect(await resolvePostImage({}, async () => null)).toBeUndefined()

    // validatePostVideo & rejectPostVideo
    expect(() => validatePostVideo({ bytes: new Uint8Array([1]), mimeType: 'video/mp4' }, [{ url: 'https://cdn.example.com/a.png' }]))
      .toThrow(/cannot be attached together/)
    expect(() => validatePostVideo({ bytes: new Uint8Array(0), mimeType: 'video/mp4' }, undefined))
      .toThrow(/non-empty MP4/)
    expect(() => validatePostVideo({ bytes: new Uint8Array([1]), mimeType: 'video/webm' as 'video/mp4' }, undefined))
      .toThrow(/non-empty MP4/)
    expect(() => validatePostVideo({ bytes: new Uint8Array([1]), mimeType: 'video/mp4', aspectRatio: { width: 0, height: 100 } }, undefined))
      .toThrow(/positive integers/)
    expect(() => rejectPostVideo({ text: 'hi', video: { bytes: new Uint8Array([1]), mimeType: 'video/mp4' } }, 'mastodon'))
      .toThrow(/unavailable/)
  })

  it('prevents open redirects in isSafeHandoffTarget and socialHandoffFailureRedirect and blocks metadata.goog in url-guard', () => {
    expect(isSafeHandoffTarget('/dashboard?tab=1#top')).toBe(true)
    expect(isSafeHandoffTarget('https://app.example.com/home', ['App.Example.com'])).toBe(true)

    for (const unsafe of [
      '',
      '//evil.example/steal',
      '/\\evil.example/steal',
      '/\t/evil.example',
      '/ok\r\nSet-Cookie: a=1',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://user:pass@app.example.com/',
      'https://evil.example/home',
    ]) {
      expect(isSafeHandoffTarget(unsafe, ['app.example.com'])).toBe(false)
    }

    // Failure redirect preserves existing query + hash and sets no-store + no-referrer
    const failRes = socialHandoffFailureRedirect('access_denied', { redirectTo: '/login?from=oauth#err' })
    expect(failRes.status).toBe(302)
    expect(failRes.headers.get('location')).toBe('/login?from=oauth&social_error=access_denied#err')
    expect(failRes.headers.get('cache-control')).toBe('no-store')
    expect(failRes.headers.get('referrer-policy')).toBe('no-referrer')

    // url-guard blocks metadata.goog and trailing-dot internal hosts
    expect(() => assertSafePublicHttpsUrl('https://metadata.goog/computeMetadata/v1/')).toThrow(/public host/)
    expect(() => assertSafePublicHttpsUrl('https://metadata.google.internal./v1')).toThrow(/public host/)
    expect(() => assertSafePublicHttpsUrl('https://[fe80::1]/jwks')).toThrow(/public host/)
    expect(() => assertSafePublicHttpsUrl('https://[fc00::1]/jwks')).toThrow(/public host/)
  })

  it('generates RFC 7636 S256 PKCE proof and enforces single-use browser-bound OAuth flow state', async () => {
    const proof = await createS256Proof()
    expect(proof.codeVerifier.length).toBeGreaterThanOrEqual(43)
    expect(proof.codeChallenge).toBe(createHash('sha256').update(proof.codeVerifier).digest('base64url'))
    expect(proof.codeChallenge).not.toContain('=')

    useOAuthFlowStore(memoryOAuthFlowStore())
    const issued = await issueOAuthFlow({
      purpose: 'social:github',
      ttlMs: 60_000,
      userId: 9,
      nonce: true,
      data: { redirectTo: '/settings' },
    })
    expect(issued.state).toMatch(/^[a-f0-9]{64}$/)
    expect(issued.secret).toBeTruthy()
    expect(issued.nonce).toBeTruthy()

    // Wrong purpose or wrong browser secret cannot redeem (and does not consume valid flow prematurely on wrong purpose)
    expect(await consumeOAuthFlow(issued.state, { purpose: 'social:google', browserSecret: issued.secret })).toBeNull()
    expect(await consumeOAuthFlow(issued.state, { purpose: 'social:github', browserSecret: 'wrong-secret' })).toBeNull()

    // Correct redemption succeeds once and single-use replay returns null
    const consumed = await consumeOAuthFlow(issued.state, { purpose: 'social:github', browserSecret: issued.secret })
    expect(consumed?.userId).toBe(9)
    expect(consumed?.data).toEqual({ redirectTo: '/settings' })
    expect(await consumeOAuthFlow(issued.state, { purpose: 'social:github', browserSecret: issued.secret })).toBeNull()
  })
})
