import type { ImageData } from 'ts-images'
import { decode, encode, getMetadata, resize } from 'ts-images'

export type UploadImageFormat = 'jpeg' | 'png' | 'webp' | 'avif' | 'gif'

export interface SanitizedImage {
  bytes: Uint8Array
  width: number
  height: number
  format: UploadImageFormat
  /** Present when `thumbnail` was asked for. */
  thumbnail?: SanitizedThumbnail
}

export interface SanitizedThumbnail {
  bytes: Uint8Array
  width: number
  height: number
  format: UploadImageFormat
}

export interface SanitizeImageUploadOptions {
  /** Largest upload accepted, and largest result returned. Default 12 MiB. */
  maxBytes?: number
  /** Largest decoded image accepted, in pixels. Default 40 million. */
  maxPixels?: number
  /** Scale down so the longest side is at most this many pixels. Never scales up. */
  maxDimension?: number
  /** The encoding to return. Default: the source's. */
  format?: UploadImageFormat
  /** Encoder quality, 1 to 100. Default 90. PNG ignores it. */
  quality?: number
  /**
   * When the requested encoding is not smaller than the sanitized source
   * encoding (the source's format at 90) at the same dimensions, return that
   * instead. Either way only pixels are encoded: the upload itself is never
   * returned.
   */
  keepIfSmaller?: boolean
  /** Also return a smaller copy, made from the same decoded pixels. */
  thumbnail?: { maxDimension: number, format?: UploadImageFormat, quality?: number }
}

const FORMATS: readonly UploadImageFormat[] = ['jpeg', 'png', 'webp', 'avif', 'gif']
const DEFAULT_QUALITY = 90

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  if (offset < 0 || offset + length > bytes.byteLength)
    return ''

  let out = ''
  for (let i = 0; i < length; i++)
    out += String.fromCharCode(bytes[offset + i]!)
  return out
}

/**
 * Inspect magic headers for supported image upload formats:
 * JPEG, PNG, WebP, GIF (`GIF87a`/`GIF89a`), and AVIF (`ftypavif`/`ftypavis` ISO BMFF).
 */
export function detectUploadImageFormat(bytes: Uint8Array): UploadImageFormat | null {
  if (bytes.byteLength >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF)
    return 'jpeg'

  if (
    bytes.byteLength >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47
    && bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A
  ) {
    return 'png'
  }

  if (bytes.byteLength >= 12 && asciiAt(bytes, 0, 4) === 'RIFF' && asciiAt(bytes, 8, 4) === 'WEBP')
    return 'webp'

  if (bytes.byteLength >= 6) {
    const header = asciiAt(bytes, 0, 6)
    if (header === 'GIF87a' || header === 'GIF89a')
      return 'gif'
  }

  if (bytes.byteLength >= 12 && asciiAt(bytes, 4, 4) === 'ftyp') {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const rawSize = view.getUint32(0, false)
    const boxEnd = rawSize >= 12 ? Math.min(rawSize, bytes.byteLength) : bytes.byteLength
    const majorBrand = asciiAt(bytes, 8, 4)
    if (majorBrand === 'avif' || majorBrand === 'avis')
      return 'avif'

    for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
      const brand = asciiAt(bytes, offset, 4)
      if (brand === 'avif' || brand === 'avis')
        return 'avif'
    }
  }

  return null
}

function positiveWhole(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0))
    throw new RangeError(`${name} must be a positive whole number`)
}

function checkQuality(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > 100))
    throw new RangeError(`${name} must be a whole number from 1 to 100`)
}

function checkFormat(value: string | undefined, name: string): void {
  if (value !== undefined && !FORMATS.includes(value as UploadImageFormat))
    throw new TypeError(`${name} must be jpeg, png, webp, avif or gif`)
}

function encodeUploadImage(pixels: ImageData, format: UploadImageFormat, quality: number): Promise<Uint8Array> {
  if (format === 'avif') {
    let hasTransparency = false

    for (let i = 3; i < pixels.data.length; i += 4) {
      if (pixels.data[i]! < 255) {
        hasTransparency = true
        break
      }
    }

    if (hasTransparency) {
      const opaque = new Uint8ClampedArray(pixels.data.length)

      for (let i = 0; i < pixels.data.length; i += 4) {
        const a = pixels.data[i + 3]! / 255
        opaque[i] = Math.round(pixels.data[i]! * a + 255 * (1 - a))
        opaque[i + 1] = Math.round(pixels.data[i + 1]! * a + 255 * (1 - a))
        opaque[i + 2] = Math.round(pixels.data[i + 2]! * a + 255 * (1 - a))
        opaque[i + 3] = 255
      }

      return encode({ ...pixels, data: opaque, hasAlpha: false }, 'avif', { quality })
    }
  }

  return encode(pixels, format, { quality })
}

/** Only the pixel data: never EXIF, XMP, comments or other source metadata. */
function pixelsOnly(image: ImageData): ImageData {
  return { width: image.width, height: image.height, data: image.data, colorSpace: image.colorSpace, hasAlpha: image.hasAlpha, bitDepth: image.bitDepth } as ImageData
}

/** Scale `image` down so its longest side is at most `maxDimension`, keeping its shape. */
function fitWithin(image: ImageData, maxDimension: number | undefined): ImageData {
  if (maxDimension === undefined) return image

  const longest = Math.max(image.width, image.height)
  if (longest <= maxDimension) return image

  const scale = maxDimension / longest
  const width = Math.max(1, Math.round(image.width * scale))
  const height = Math.max(1, Math.round(image.height * scale))
  return pixelsOnly(resize(image, { width, height, fit: 'fill' }))
}

/**
 * Bound decoding, apply camera orientation, and publish pixels without private
 * metadata. Optionally scale down, re-encode, keep the smaller of the requested
 * and the source encoding, and cut a thumbnail, all from one decode.
 */
export async function sanitizeImageUpload(bytes: Uint8Array, options: SanitizeImageUploadOptions = {}): Promise<SanitizedImage> {
  const maxBytes = options.maxBytes ?? 12 * 1024 * 1024
  const maxPixels = options.maxPixels ?? 40_000_000
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || !Number.isSafeInteger(maxPixels) || maxPixels <= 0)
    throw new RangeError('Image limits must be positive whole numbers')

  positiveWhole(options.maxDimension, 'maxDimension')
  checkQuality(options.quality, 'quality')
  checkFormat(options.format, 'format')

  if (options.thumbnail) {
    positiveWhole(options.thumbnail.maxDimension, 'thumbnail.maxDimension')
    if (options.thumbnail.maxDimension === undefined) throw new RangeError('thumbnail.maxDimension must be a positive whole number')

    checkQuality(options.thumbnail.quality, 'thumbnail.quality')
    checkFormat(options.thumbnail.format, 'thumbnail.format')
  }

  if (!bytes.byteLength || bytes.byteLength > maxBytes) throw new RangeError('Image exceeds the upload byte limit')

  const detected = detectUploadImageFormat(bytes)
  const metadata = await getMetadata(bytes)
  const metaFormat = String(metadata.format).toLowerCase()
  const normalizedMeta = (metaFormat === 'jpg' ? 'jpeg' : metaFormat) as UploadImageFormat
  const source = detected ?? normalizedMeta
  if (!FORMATS.includes(source) || (detected && FORMATS.includes(normalizedMeta) && detected !== normalizedMeta))
    throw new TypeError('Send a JPEG, PNG, WebP, AVIF or GIF photo')
  if (!Number.isSafeInteger(metadata.width) || !Number.isSafeInteger(metadata.height) || metadata.width <= 0 || metadata.height <= 0 || metadata.width * metadata.height > maxPixels)
    throw new RangeError('Image exceeds the decoded pixel limit')

  const decoded = pixelsOnly(await decode(bytes, { applyOrientation: true }))
  const pixels = fitWithin(decoded, options.maxDimension)
  const format = options.format ?? source
  const quality = options.quality ?? DEFAULT_QUALITY
  let output = await encodeUploadImage(pixels, format, quality)
  let outputFormat = format

  if (options.keepIfSmaller && (format !== source || quality !== DEFAULT_QUALITY)) {
    const sanitized = await encodeUploadImage(pixels, source, DEFAULT_QUALITY)

    if (output.byteLength >= sanitized.byteLength) {
      output = sanitized
      outputFormat = source
    }
  }

  if (output.byteLength > maxBytes) throw new RangeError('Normalized image exceeds the upload byte limit')

  const result: SanitizedImage = { bytes: output, width: pixels.width, height: pixels.height, format: outputFormat }

  if (options.thumbnail) {
    const small = fitWithin(pixels, options.thumbnail.maxDimension)
    const thumbnailFormat = options.thumbnail.format ?? outputFormat
    const thumbnailBytes = await encodeUploadImage(small, thumbnailFormat, options.thumbnail.quality ?? quality)
    result.thumbnail = { bytes: thumbnailBytes, width: small.width, height: small.height, format: thumbnailFormat }
  }

  return result
}
