import { afterEach, describe, expect, it } from 'bun:test'
import { FileValidationError, Storage, uploadedFile } from '../src'

const VALID_JPEG = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01])
const VALID_PNG = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D])

afterEach(() => {
  Storage.reset()
})

describe('UploadedFile validation and Laravel-style helpers', () => {
  it('sniffs magic bytes instead of trusting spoofed client MIME types', async () => {
    const spoofed = uploadedFile(new File(['<script>alert(1)</script>'], 'photo.jpg', { type: 'image/jpeg' }))
    expect(await spoofed.detectMimeType()).toBe('image/jpeg')
    const checked = await spoofed.check({ image: true })
    expect(checked.ok).toBe(false)
    if (!checked.ok)
      expect(checked.code).toBe('not_image')
  })

  it('accepts valid images and verifies size, extension, and MIME rules', async () => {
    const jpeg = uploadedFile(new File([VALID_JPEG], 'field.jpg', { type: 'image/jpeg' }))
    expect(await jpeg.detectMimeType()).toBe('image/jpeg')

    const verified = await jpeg.validate({
      image: true,
      maxBytes: 1024,
      mimes: ['image/jpeg', 'image/png'],
      extensions: ['jpg', 'jpeg', 'png'],
    })
    expect(verified.mime).toBe('image/jpeg')
    expect(verified.bytes.byteLength).toBe(VALID_JPEG.byteLength)

    // Rejects PNG masquerading as JPEG when only image/jpeg is allowed
    const pngAsJpg = uploadedFile(new File([VALID_PNG], 'fake.jpg', { type: 'image/jpeg' }))
    await expect(pngAsJpg.validate({ mimes: ['image/jpeg'] })).rejects.toBeInstanceOf(FileValidationError)
  })

  it('rejects empty and oversized files with typed 422 FileValidationError', async () => {
    const empty = uploadedFile(new File([], 'empty.jpg', { type: 'image/jpeg' }))
    const emptyRes = await empty.check({ image: true })
    expect(emptyRes.ok).toBe(false)
    if (!emptyRes.ok)
      expect(emptyRes.code).toBe('empty')

    const big = uploadedFile(new File([VALID_JPEG], 'field.jpg', { type: 'image/jpeg' }))
    try {
      await big.validate({ maxBytes: 4 })
      throw new Error('Expected validate() to throw')
    }
    catch (err) {
      expect(err).toBeInstanceOf(FileValidationError)
      expect((err as FileValidationError).code).toBe('too_large')
      expect((err as FileValidationError).status).toBe(422)
    }
  })

  it('validates and stores in one call via storeValidated()', async () => {
    const fake = Storage.fake('uploads')
    const jpeg = uploadedFile(new File([VALID_JPEG], 'harvest.jpg', { type: 'image/jpeg' }))
    const saved = await jpeg.storeValidated('photos', { image: true, maxKb: 10 }, 'uploads', { scan: false })
    expect(saved.mime).toBe('image/jpeg')
    expect(saved.path.startsWith('photos/')).toBe(true)
    expect(await fake.exists(saved.path)).toBe(true)
  })
})
