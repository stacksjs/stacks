import type { ImageData } from 'ts-images'
import { decode, encode, getMetadata, resize } from 'ts-images'

export type UploadImageFormat = 'jpeg' | 'png' | 'webp'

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

const FORMATS: readonly UploadImageFormat[] = ['jpeg', 'png', 'webp']
const DEFAULT_QUALITY = 90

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
    throw new TypeError(`${name} must be jpeg, png or webp`)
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
  const metadata = await getMetadata(bytes)
  const sourceFormat = String(metadata.format).toLowerCase()
  const source = (sourceFormat === 'jpg' ? 'jpeg' : sourceFormat) as UploadImageFormat
  if (!FORMATS.includes(source)) throw new TypeError('Send a JPEG, PNG or WebP photo')
  if (!Number.isSafeInteger(metadata.width) || !Number.isSafeInteger(metadata.height) || metadata.width <= 0 || metadata.height <= 0 || metadata.width * metadata.height > maxPixels)
    throw new RangeError('Image exceeds the decoded pixel limit')

  const decoded = pixelsOnly(await decode(bytes, { applyOrientation: true }))
  const pixels = fitWithin(decoded, options.maxDimension)
  const format = options.format ?? source
  const quality = options.quality ?? DEFAULT_QUALITY
  let output = await encode(pixels, format, { quality })
  let outputFormat = format
  if (options.keepIfSmaller && (format !== source || quality !== DEFAULT_QUALITY)) {
    const sanitized = await encode(pixels, source, { quality: DEFAULT_QUALITY })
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
    const thumbnailBytes = await encode(small, thumbnailFormat, { quality: options.thumbnail.quality ?? quality })
    result.thumbnail = { bytes: thumbnailBytes, width: small.width, height: small.height, format: thumbnailFormat }
  }
  return result
}
