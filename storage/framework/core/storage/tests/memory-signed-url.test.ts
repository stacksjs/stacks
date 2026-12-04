import { afterEach, describe, expect, it } from 'bun:test'
import {
  createMemoryStorage,
  InMemoryStorageAdapter,
  Storage,
  verifySignedMemoryUrl,
} from '../src'

afterEach(() => {
  Storage.restore()
})

describe('InMemoryStorageAdapter signedUrl() & verifySignedMemoryUrl()', () => {
  it('generates and verifies HMAC-SHA256 memory:// signed URLs', async () => {
    const adapter = createMemoryStorage({ secret: 'test-signing-secret-1234' })
    await adapter.write('Reports/Q4 Summary.pdf', 'pdf-bytes')

    const url = await adapter.signedUrl('Reports/Q4 Summary.pdf', { expiresIn: 300 })
    expect(url).toStartWith('memory://Reports/Q4%20Summary.pdf?expires=')
    expect(url).toContain('&signature=')

    const verified = verifySignedMemoryUrl(url, 'test-signing-secret-1234')
    expect(verified.valid).toBe(true)
    expect(verified.path).toBe('Reports/Q4 Summary.pdf')
    expect(typeof verified.expires).toBe('number')
  })

  it('supports configurable baseUrl (origin and path prefix)', async () => {
    const adapter = new InMemoryStorageAdapter({
      baseUrl: 'https://files.example.test/storage',
      secret: 'my-secret',
    })
    const url = await adapter.signedUrl('avatars/ada.png', { expiresIn: 120 })
    expect(url).toStartWith('https://files.example.test/storage/avatars/ada.png?expires=')

    const verified = verifySignedMemoryUrl(url, 'my-secret')
    expect(verified.valid).toBe(true)
    expect(verified.path).toBe('storage/avatars/ada.png')

    // Per-call baseUrl override
    const overridden = await adapter.signedUrl('avatars/ada.png', {
      expiresIn: 120,
      baseUrl: 'https://cdn.example.test',
    })
    expect(overridden).toStartWith('https://cdn.example.test/avatars/ada.png?expires=')
    const verifiedOverride = verifySignedMemoryUrl(overridden, 'my-secret')
    expect(verifiedOverride.valid).toBe(true)
    expect(verifiedOverride.path).toBe('avatars/ada.png')
  })

  it('rejects tampered paths, tampered expiry, wrong secrets, expired URLs, and malformed inputs', async () => {
    const adapter = createMemoryStorage({ secret: 'secret-A' })
    const url = await adapter.signedUrl('private/a.txt', { expiresIn: 60 })

    // Wrong secret
    expect(verifySignedMemoryUrl(url, 'secret-B')).toEqual({ valid: false, reason: 'bad_signature' })

    // Tampered path
    const tamperedPath = url.replace('private/a.txt', 'private/b.txt')
    expect(verifySignedMemoryUrl(tamperedPath, 'secret-A')).toEqual({ valid: false, reason: 'bad_signature' })

    // Tampered expiry
    const tamperedExpiry = url.replace(/expires=\d+/, 'expires=9999999999')
    expect(verifySignedMemoryUrl(tamperedExpiry, 'secret-A')).toEqual({ valid: false, reason: 'bad_signature' })

    // Tampered signature
    const tamperedSig = `${url.slice(0, -1)}${url.endsWith('a') ? 'b' : 'a'}`
    expect(verifySignedMemoryUrl(tamperedSig, 'secret-A')).toEqual({ valid: false, reason: 'bad_signature' })

    // Expired URL (valid signature, but clock past expiry)
    const expiredUrl = await adapter.signedUrl('private/a.txt', { expiresIn: new Date(Date.now() - 5_000) })
    const expiredResult = verifySignedMemoryUrl(expiredUrl, 'secret-A')
    expect(expiredResult.valid).toBe(false)
    expect(expiredResult.reason).toBe('expired')
    expect(expiredResult.path).toBe('private/a.txt')

    // Malformed URLs
    expect(verifySignedMemoryUrl('', 'secret-A')).toEqual({ valid: false, reason: 'malformed' })
    expect(verifySignedMemoryUrl('memory://no-query', 'secret-A')).toEqual({ valid: false, reason: 'malformed' })
    expect(verifySignedMemoryUrl('not a url', 'secret-A')).toEqual({ valid: false, reason: 'malformed' })
  })

  it('works seamlessly with Storage.fake() + Storage.temporaryUrl() and Storage.signedUrl()', async () => {
    const disk = Storage.fake('s3')
    await disk.put('invoices/2026-01.pdf', 'fake-pdf')

    const tempUrl = await Storage.disk('s3').temporaryUrl('invoices/2026-01.pdf', { expiresIn: 300 })
    expect(tempUrl).toStartWith('memory://invoices/2026-01.pdf?expires=')
    expect(verifySignedMemoryUrl(tempUrl).valid).toBe(true)

    const facadeTempUrl = await Storage.temporaryUrl('invoices/2026-01.pdf', 300, { disk: 's3' })
    expect(facadeTempUrl).toStartWith('memory://invoices/2026-01.pdf?expires=')
    const check = verifySignedMemoryUrl(facadeTempUrl)
    expect(check.valid).toBe(true)
    expect(check.path).toBe('invoices/2026-01.pdf')
  })
})
