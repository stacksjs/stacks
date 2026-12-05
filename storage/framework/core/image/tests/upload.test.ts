import { expect, test } from 'bun:test'
import { createImageData, encode, getMetadata } from 'ts-images'
import { detectUploadImageFormat, sanitizeImageUpload } from '../src/upload'

const privateText = Buffer.from('private GPS and camera comment')

/** A 2x4 JPEG carrying an EXIF orientation (rotate 90°, so 4x2 upright) and a private comment. */
async function annotatedJpeg(): Promise<Buffer> {
  const image = createImageData(2, 4)
  image.data.fill(255)
  const jpeg = await encode(image, 'jpeg')
  // A standard little-endian EXIF orientation IFD, followed by a JPEG comment.
  const exif = Buffer.from('45786966000049492a0008000000010012010300010000000600000000000000', 'hex')
  return Buffer.concat([jpeg.subarray(0, 2), Buffer.from([255, 225, 0, exif.length + 2]), exif,
    Buffer.from([255, 254, 0, privateText.length + 2]), privateText, jpeg.subarray(2)])
}

/** Deterministic noise, which compresses like a photograph rather than like flat colour. */
function noise(width: number, height: number): ReturnType<typeof createImageData> {
  const image = createImageData(width, height)
  let seed = 7
  for (let index = 0; index < image.data.length; index++) {
    seed = (seed * 1103515245 + 12345) & 0x7FFFFFFF
    image.data[index] = index % 4 === 3 ? 255 : seed % 256
  }
  return image
}

test('private upload normalization removes embedded metadata and applies orientation', async () => {
  const annotated = await annotatedJpeg()
  const result = await sanitizeImageUpload(annotated)
  expect(result).toMatchObject({ width: 4, height: 2, format: 'jpeg' })
  expect(Buffer.from(result.bytes).includes(privateText)).toBe(false)
  expect(Buffer.from(result.bytes).includes(Buffer.from('Exif'))).toBe(false)
  expect(await getMetadata(result.bytes)).toMatchObject({ width: 4, height: 2 })
})

test('upload budgets reject bytes and excessive decoded dimensions before publishing', async () => {
  const png = await encode(createImageData(4, 4), 'png')
  await expect(sanitizeImageUpload(png, { maxBytes: 1 })).rejects.toThrow(/byte limit/)
  await expect(sanitizeImageUpload(png, { maxPixels: 15 })).rejects.toThrow(/pixel limit/)
  await expect(sanitizeImageUpload(png, { maxPixels: 0 })).rejects.toThrow(/positive/)
  const result = await sanitizeImageUpload(png)
  expect(result).toMatchObject({ width: 4, height: 4, format: 'png' })
})

test('maxDimension scales the longest side down, keeps the shape, and never scales up', async () => {
  const wide = await encode(noise(40, 20), 'png')
  const scaled = await sanitizeImageUpload(wide, { maxDimension: 10 })
  expect(scaled).toMatchObject({ width: 10, height: 5, format: 'png' })
  expect(await getMetadata(scaled.bytes)).toMatchObject({ width: 10, height: 5 })
  expect(await sanitizeImageUpload(await encode(noise(20, 40), 'png'), { maxDimension: 10 })).toMatchObject({ width: 5, height: 10 })
  expect(await sanitizeImageUpload(wide, { maxDimension: 100 })).toMatchObject({ width: 40, height: 20 })
})

test('format and quality choose the encoding, and the default is still the source format at 90', async () => {
  const png = await encode(noise(64, 64), 'png')
  const webp = await sanitizeImageUpload(png, { format: 'webp', quality: 75 })
  expect(webp.format).toBe('webp')
  expect(String((await getMetadata(webp.bytes)).format).toLowerCase()).toBe('webp')
  expect((await sanitizeImageUpload(png)).format).toBe('png')

  const jpeg = await encode(noise(64, 64), 'jpeg')
  const low = await sanitizeImageUpload(jpeg, { quality: 30 })
  const high = await sanitizeImageUpload(jpeg, { quality: 95 })
  expect(low.bytes.byteLength).toBeLessThan(high.bytes.byteLength)
  expect((await sanitizeImageUpload(jpeg)).bytes).toEqual((await sanitizeImageUpload(jpeg, { quality: 90 })).bytes)
})

test('keepIfSmaller returns the sanitized source encoding when the requested one is not smaller', async () => {
  const png = await encode(noise(64, 64), 'png')
  // A JPEG of noise at 90 is larger than its PNG, so the PNG is kept.
  const kept = await sanitizeImageUpload(png, { format: 'jpeg', quality: 90, keepIfSmaller: true })
  expect(kept.format).toBe('png')
  expect(kept.bytes).toEqual((await sanitizeImageUpload(png)).bytes)
  // WebP at 75 is smaller, so it is used.
  expect((await sanitizeImageUpload(png, { format: 'webp', quality: 75, keepIfSmaller: true })).format).toBe('webp')
  // Without the option the requested format is used even when larger.
  expect((await sanitizeImageUpload(png, { format: 'jpeg', quality: 90 })).format).toBe('jpeg')
})

test('keepIfSmaller never hands back the upload itself: metadata is stripped either way', async () => {
  const annotated = await annotatedJpeg()
  // Quality 100 is larger than the sanitized original at 90, so that original is kept.
  const kept = await sanitizeImageUpload(annotated, { quality: 100, keepIfSmaller: true })
  expect(kept).toMatchObject({ width: 4, height: 2, format: 'jpeg' })
  expect(kept.bytes).toEqual((await sanitizeImageUpload(annotated)).bytes)
  for (const result of [kept, await sanitizeImageUpload(annotated, { format: 'png', keepIfSmaller: true })]) {
    expect(Buffer.from(result.bytes).includes(privateText)).toBe(false)
    expect(Buffer.from(result.bytes).includes(Buffer.from('Exif'))).toBe(false)
  }
})

test('thumbnail is a smaller copy made from the same decoded, upright pixels', async () => {
  const png = await encode(noise(40, 20), 'png')
  const result = await sanitizeImageUpload(png, { maxDimension: 20, format: 'webp', quality: 75, thumbnail: { maxDimension: 8, format: 'webp', quality: 70 } })
  expect(result).toMatchObject({ width: 20, height: 10, format: 'webp' })
  expect(result.thumbnail).toMatchObject({ width: 8, height: 4, format: 'webp' })
  expect(await getMetadata(result.thumbnail!.bytes)).toMatchObject({ width: 8, height: 4 })
  expect((await sanitizeImageUpload(png)).thumbnail).toBeUndefined()

  // The camera orientation is applied before the thumbnail is cut: 2x4 on disk, 4x2 upright.
  const upright = await sanitizeImageUpload(await annotatedJpeg(), { thumbnail: { maxDimension: 2 } })
  expect(upright.thumbnail).toMatchObject({ width: 2, height: 1, format: 'jpeg' })
  expect(Buffer.from(upright.thumbnail!.bytes).includes(privateText)).toBe(false)
})

test('the new options are checked before any work', async () => {
  const png = await encode(noise(4, 4), 'png')
  await expect(sanitizeImageUpload(png, { maxDimension: 0 })).rejects.toThrow(RangeError)
  await expect(sanitizeImageUpload(png, { maxDimension: 1.5 })).rejects.toThrow(RangeError)
  await expect(sanitizeImageUpload(png, { quality: 0 })).rejects.toThrow(RangeError)
  await expect(sanitizeImageUpload(png, { quality: 101 })).rejects.toThrow(RangeError)
  await expect(sanitizeImageUpload(png, { format: 'bmp' as never })).rejects.toThrow(TypeError)
  await expect(sanitizeImageUpload(png, { thumbnail: { maxDimension: 0 } })).rejects.toThrow(RangeError)
  await expect(sanitizeImageUpload(png, { thumbnail: { maxDimension: 2, format: 'bmp' as never } })).rejects.toThrow(TypeError)
})

test('supports AVIF (ftypavif / ftypavis) uploads and re-encoding', async () => {
  const raw = noise(16, 12)
  const avif = await encode(raw, 'avif')
  expect(detectUploadImageFormat(avif)).toBe('avif')

  const sanitizedAvif = await sanitizeImageUpload(avif)
  expect(sanitizedAvif).toMatchObject({ width: 16, height: 12, format: 'avif' })
  expect(detectUploadImageFormat(sanitizedAvif.bytes)).toBe('avif')

  // Also test ISO BMFF `ftypavis` brand (AVIF image sequence)
  const avis = new Uint8Array(avif)
  avis[11] = 's'.charCodeAt(0)
  expect(detectUploadImageFormat(avis)).toBe('avif')
  const sanitizedAvis = await sanitizeImageUpload(avis, { maxDimension: 8, format: 'webp' })
  expect(sanitizedAvis).toMatchObject({ width: 8, height: 6, format: 'webp' })
})

test('supports GIF (GIF87a and GIF89a) uploads and format conversion', async () => {
  const gif89 = await encode(noise(4, 4), 'gif')
  const gif87 = new Uint8Array(Buffer.from('47494638376101000100800000ffffff0000002c00000000010001000002024401003b', 'hex'))

  expect(detectUploadImageFormat(gif89)).toBe('gif')
  expect(detectUploadImageFormat(gif87)).toBe('gif')

  const sanitized89 = await sanitizeImageUpload(gif89)
  expect(sanitized89).toMatchObject({ width: 4, height: 4, format: 'gif' })
  expect(detectUploadImageFormat(sanitized89.bytes)).toBe('gif')

  const sanitized87 = await sanitizeImageUpload(gif87, { format: 'png' })
  expect(sanitized87).toMatchObject({ width: 1, height: 1, format: 'png' })
  expect(detectUploadImageFormat(sanitized87.bytes)).toBe('png')
})
