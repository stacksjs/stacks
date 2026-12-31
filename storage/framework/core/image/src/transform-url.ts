import type { ResizeFit } from 'ts-images'
import type { ImageFormat, ImageMimeType } from './index'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { decode, encode, getMetadata, resize } from 'ts-images'

export interface ImageTransformParams {
  w?: number
  h?: number
  fit?: ResizeFit
  format?: ImageFormat
  q?: number
  dpr?: number
}

export interface NormalizedImageTransformParams {
  w?: number
  h?: number
  fit: ResizeFit
  format?: ImageFormat
  q: number
  dpr: number
}

export interface SignedImageUrlOptions {
  baseUrl?: string
  prefix?: string
  expiresInSeconds?: number
  expires?: number
  secret?: string
  now?: number
}

export interface VerifyImageTransformOptions {
  now?: number
  params?: ImageTransformParams
}

export type ImageVerifyFailureReason = 'missing' | 'invalid' | 'expired'

export type VerifyImageTransformResult =
  | { valid: true, reason?: undefined }
  | { valid: false, reason: ImageVerifyFailureReason }

export interface ImageTransformResult {
  bytes: Uint8Array
  mimeType?: ImageMimeType
  format?: ImageFormat
  width?: number
  height?: number
  etag?: string
}

export interface ImageTransformHandlerOptions {
  secret: string
  prefix?: string
  resolveSource: (path: string, request: Request) => Promise<Uint8Array | string | null | undefined> | Uint8Array | string | null | undefined
  transform?: (source: Uint8Array, params: NormalizedImageTransformParams, request: Request) => Promise<ImageTransformResult> | ImageTransformResult
  cacheControl?: string
  maxWidth?: number
  maxHeight?: number
  /** Maximum source image size in bytes before reading/decoding (default: 20 MiB). */
  maxSourceBytes?: number
  /** Maximum decoded source pixel count (width * height) before decoding (default: 40,000,000). */
  maxSourcePixels?: number
  now?: () => number
}

const DEFAULT_MAX_SOURCE_BYTES = 20 * 1024 * 1024
const DEFAULT_MAX_SOURCE_PIXELS = 40_000_000
const VALID_FITS = new Set<ResizeFit>(['cover', 'contain', 'fill', 'inside', 'outside'])
const VALID_FORMATS = new Set<ImageFormat>(['avif', 'webp', 'jpeg', 'png'])
const ALLOWED_SOURCE_FORMATS = new Set<string>(['avif', 'webp', 'jpeg', 'jpg', 'png', 'gif'])
const ALLOWED_RESPONSE_MIMES = new Set<string>(['image/avif', 'image/webp', 'image/jpeg', 'image/png', 'image/gif'])
const FORMAT_MIME: Record<ImageFormat, string> = {
  avif: 'image/avif',
  webp: 'image/webp',
  jpeg: 'image/jpeg',
  png: 'image/png',
}
const CANONICAL_PARAM_KEYS: readonly (keyof ImageTransformParams)[] = ['dpr', 'fit', 'format', 'h', 'q', 'w']

class ImageTransformRejection extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = 'ImageTransformRejection'
  }
}

function canonicalizeTransformParams(params?: ImageTransformParams): string {
  if (!params)
    return ''

  const entries: string[] = []

  for (const key of CANONICAL_PARAM_KEYS) {
    const value = params[key]
    if (value !== undefined)
      entries.push(`${key}=${String(value)}`)
  }

  return entries.join('&')
}

function validateTransformParams(params: ImageTransformParams): void {
  if (params.w !== undefined && (!Number.isInteger(params.w) || params.w < 1 || params.w > 16_384))
    throw new TypeError('Image transform width (w) must be an integer between 1 and 16384')
  if (params.h !== undefined && (!Number.isInteger(params.h) || params.h < 1 || params.h > 16_384))
    throw new TypeError('Image transform height (h) must be an integer between 1 and 16384')
  if (params.q !== undefined && (!Number.isInteger(params.q) || params.q < 1 || params.q > 100))
    throw new TypeError('Image transform quality (q) must be an integer between 1 and 100')
  if (params.dpr !== undefined && (!Number.isFinite(params.dpr) || params.dpr <= 0 || params.dpr > 8))
    throw new TypeError('Image transform dpr must be a finite number between 0 and 8')
  if (params.fit !== undefined && !VALID_FITS.has(params.fit))
    throw new TypeError(`Unsupported image transform fit: ${String(params.fit)}`)
  if (params.format !== undefined && !VALID_FORMATS.has(params.format))
    throw new TypeError(`Unsupported image transform format: ${String(params.format)}`)
}

function normalizeSigningPath(path: string): string {
  return path.replace(/^\/+/, '')
}

function encodeImagePathSegments(path: string): string {
  return normalizeSigningPath(path)
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/')
}

function buildSigningPayload(path: string, expires: number, params?: ImageTransformParams): string {
  const canonical = canonicalizeTransformParams(params)
  return canonical ? `${path}\n${expires}\n${canonical}` : `${path}\n${expires}`
}

/**
 * Canonically sign an image transform request.
 * Backward compatible with 3-arg calls `signImageTransform(path, expires, secret)`.
 */
export function signImageTransform(
  path: string,
  expires: number,
  secret: string,
  params?: ImageTransformParams,
): string {
  return createHmac('sha256', secret)
    .update(buildSigningPayload(path, expires, params))
    .digest('base64url')
}

export function verifyImageTransformDetailed(
  path: string,
  expires: number,
  signature: string,
  secret: string,
  options: VerifyImageTransformOptions = {},
): VerifyImageTransformResult {
  if (!signature || !Number.isInteger(expires))
    return { valid: false, reason: 'missing' }

  const expected = Buffer.from(signImageTransform(path, expires, secret, options.params))
  const actual = Buffer.from(signature)
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
    return { valid: false, reason: 'invalid' }

  const now = options.now ?? Date.now()
  if (expires * 1000 <= now)
    return { valid: false, reason: 'expired' }

  return { valid: true }
}

/**
 * Verify a signed image transform request.
 * Backward compatible with `verifyImageTransform(path, expires, signature, secret, now?)`
 * and also supports transform params via `verifyImageTransform(path, expires, signature, secret, { now, params })`
 * or `verifyImageTransform(path, expires, signature, secret, now, params)`.
 */
export function verifyImageTransform(
  path: string,
  expires: number,
  signature: string,
  secret: string,
  nowOrOptions?: number | VerifyImageTransformOptions,
  params?: ImageTransformParams,
): boolean {
  const options: VerifyImageTransformOptions = typeof nowOrOptions === 'object' && nowOrOptions !== null
    ? nowOrOptions
    : { now: nowOrOptions, params }
  return verifyImageTransformDetailed(path, expires, signature, secret, options).valid
}

/**
 * Build a signed on-the-fly image transform URL such as
 * `/_img/<encoded-path>?w=800&format=webp&q=80&expires=...&sig=...`.
 */
export function signedImageUrl(
  path: string,
  params: ImageTransformParams = {},
  options: SignedImageUrlOptions = {},
): string {
  validateTransformParams(params)

  const secret = options.secret ?? process.env.IMAGE_SIGNING_SECRET ?? process.env.IMAGE_TRANSFORM_SECRET ?? process.env.APP_KEY
  if (!secret)
    throw new Error('signedImageUrl requires a signing secret (pass options.secret or set IMAGE_SIGNING_SECRET / IMAGE_TRANSFORM_SECRET / APP_KEY)')

  const normalizedPath = normalizeSigningPath(path)
  if (!normalizedPath)
    throw new TypeError('Image path must not be empty')
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(normalizedPath))
    throw new TypeError('Image path must not contain control characters')

  const now = options.now ?? Date.now()
  const expiresInSeconds = options.expiresInSeconds ?? 3600
  if (!Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0)
    throw new RangeError('expiresInSeconds must be a positive number')

  const expires = options.expires ?? Math.floor(now / 1000) + Math.floor(expiresInSeconds)
  if (!Number.isInteger(expires))
    throw new TypeError('expires must be an integer Unix timestamp in seconds')

  const sig = signImageTransform(normalizedPath, expires, secret, params)
  const query = new URLSearchParams()
  const order: readonly (keyof ImageTransformParams)[] = ['w', 'h', 'fit', 'format', 'q', 'dpr']

  for (const key of order) {
    const value = params[key]
    if (value !== undefined)
      query.set(key, String(value))
  }

  query.set('expires', String(expires))
  query.set('sig', sig)

  const prefix = `/${(options.prefix ?? '/_img').replace(/^\/+|\/+$/g, '')}`
  const encodedPath = encodeImagePathSegments(normalizedPath)
  const base = options.baseUrl ? options.baseUrl.replace(/\/+$/, '') : ''
  const pathWithPrefix = base && base.endsWith(prefix)
    ? `${base}/${encodedPath}`
    : `${base}${prefix}/${encodedPath}`

  return `${pathWithPrefix}?${query.toString()}`
}

function parseOptionalInt(raw: string | null, name: string, min: number, max: number): number | undefined {
  if (raw === null)
    return undefined
  if (!/^\d+$/.test(raw))
    throw new TypeError(`Invalid ${name}`)

  const parsed = Number.parseInt(raw, 10)
  if (!Number.isInteger(parsed) || parsed < min || parsed > max)
    throw new TypeError(`${name} out of range`)

  return parsed
}

function parseOptionalFloat(raw: string | null, name: string, min: number, max: number): number | undefined {
  if (raw === null)
    return undefined
  if (!/^\d+(?:\.\d+)?$/.test(raw))
    throw new TypeError(`Invalid ${name}`)

  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= min || parsed > max)
    throw new TypeError(`Invalid ${name}`)

  return parsed
}

function extractSafeImagePath(pathname: string, prefix: string): string | null {
  const cleanPrefix = `/${prefix.replace(/^\/+|\/+$/g, '')}/`
  if (!pathname.startsWith(cleanPrefix))
    return null

  const rawRelative = pathname.slice(cleanPrefix.length)
  // eslint-disable-next-line no-control-regex
  if (!rawRelative || rawRelative.includes('\\') || /[\u0000-\u001F\u007F]/.test(rawRelative))
    return null

  const rawSegments = rawRelative.split('/')
  const decodedSegments: string[] = []

  for (const segment of rawSegments) {
    if (!segment)
      return null

    let decoded: string

    try {
      decoded = decodeURIComponent(segment)
    }
    catch {
      return null
    }

    if (
      !decoded
      || decoded === '.'
      || decoded === '..'
      || decoded.includes('/')
      || decoded.includes('\\')
      // eslint-disable-next-line no-control-regex
      || /[\u0000-\u001F\u007F]/.test(decoded)
      || /(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(decoded)
    ) {
      return null
    }

    decodedSegments.push(decoded)
  }

  return decodedSegments.join('/')
}

async function defaultTransformPipeline(
  source: Uint8Array,
  params: NormalizedImageTransformParams,
  maxSourcePixels: number = DEFAULT_MAX_SOURCE_PIXELS,
): Promise<ImageTransformResult> {
  let metadata: { width: number, height: number, format?: string }

  try {
    metadata = await getMetadata(source)
  }
  catch {
    throw new ImageTransformRejection('Unsupported or invalid image source', 415)
  }

  const sourceFormat = String(metadata.format ?? '').toLowerCase()
  if (!ALLOWED_SOURCE_FORMATS.has(sourceFormat))
    throw new ImageTransformRejection('Unsupported image format', 415)

  if (
    !Number.isSafeInteger(metadata.width)
    || !Number.isSafeInteger(metadata.height)
    || metadata.width <= 0
    || metadata.height <= 0
    || metadata.width * metadata.height > maxSourcePixels
  ) {
    throw new ImageTransformRejection('Source image exceeds maximum pixel limit', 413)
  }

  const decoded = await decode(source)
  const shouldResize = params.w !== undefined || params.h !== undefined
  const resized = shouldResize
    ? resize(decoded, {
        width: params.w,
        height: params.h,
        fit: params.fit,
      })
    : decoded
  const format: ImageFormat = params.format ?? 'webp'
  const bytes = await encode(resized, format, { quality: params.q, progressive: true })
  return {
    bytes,
    format,
    mimeType: FORMAT_MIME[format],
    width: resized.width,
    height: resized.height,
  }
}

function errorResponse(body: string, status: number, extraHeaders?: Record<string, string>): Response {
  return new Response(body, {
    status,
    headers: {
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  })
}

/**
 * Create an HTTP Request handler for signed on-the-fly image transforms.
 * Verifies signature & expiry (403/410), guards path traversal & control chars (400),
 * enforces maxSourceBytes & maxSourcePixels (413), restricts to raster MIME types (415),
 * clamps dimensions to maxWidth/maxHeight, runs the transform pipeline,
 * and returns the response with ETag, `X-Content-Type-Options: nosniff`, and immutable Cache-Control headers.
 */
export function createImageTransformHandler(
  options: ImageTransformHandlerOptions,
): (request: Request) => Promise<Response> {
  if (!options.secret)
    throw new Error('createImageTransformHandler requires a signing secret')

  const prefix = options.prefix ?? '/_img'
  const cacheControl = options.cacheControl ?? 'public, max-age=31536000, immutable'
  const maxWidth = options.maxWidth ?? 4096
  const maxHeight = options.maxHeight ?? 4096
  const maxSourceBytes = options.maxSourceBytes ?? DEFAULT_MAX_SOURCE_BYTES
  const maxSourcePixels = options.maxSourcePixels ?? DEFAULT_MAX_SOURCE_PIXELS
  if (!Number.isFinite(maxSourceBytes) || maxSourceBytes <= 0)
    throw new RangeError('maxSourceBytes must be a positive finite number')
  if (!Number.isFinite(maxSourcePixels) || maxSourcePixels <= 0)
    throw new RangeError('maxSourcePixels must be a positive finite number')

  const getNow = options.now ?? (() => Date.now())
  const transformFn = options.transform
    ?? ((source: Uint8Array, params: NormalizedImageTransformParams) => defaultTransformPipeline(source, params, maxSourcePixels))

  return async (request: Request): Promise<Response> => {
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return errorResponse('Method Not Allowed', 405, { Allow: 'GET, HEAD' })

    const url = new URL(request.url)

    // Guard path traversal on both raw URL path and decoded segments
    const rawPathname = url.pathname
    if (/(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(rawPathname))
      return errorResponse('Invalid image path', 400)

    const safePath = extractSafeImagePath(rawPathname, prefix)
    if (!safePath)
      return errorResponse('Invalid image path', 400)

    const search = url.searchParams
    const sig = search.get('sig') ?? ''
    const rawExpires = search.get('expires')
    if (!sig || !rawExpires || !/^-?\d+$/.test(rawExpires))
      return errorResponse('Forbidden', 403)

    const expires = Number.parseInt(rawExpires, 10)

    let signedParams: ImageTransformParams

    try {
      const w = parseOptionalInt(search.get('w'), 'w', 1, 16_384)
      const h = parseOptionalInt(search.get('h'), 'h', 1, 16_384)
      const q = parseOptionalInt(search.get('q'), 'q', 1, 100)
      const dpr = parseOptionalFloat(search.get('dpr'), 'dpr', 0, 8)
      const rawFit = search.get('fit')
      const fit = rawFit === null ? undefined : rawFit as ResizeFit
      if (fit !== undefined && !VALID_FITS.has(fit))
        throw new TypeError('Invalid fit')

      const rawFormat = search.get('format')
      const format = rawFormat === null ? undefined : rawFormat as ImageFormat
      if (format !== undefined && !VALID_FORMATS.has(format))
        throw new TypeError('Invalid format')

      signedParams = {}
      if (w !== undefined)
        signedParams.w = w
      if (h !== undefined)
        signedParams.h = h
      if (fit !== undefined)
        signedParams.fit = fit
      if (format !== undefined)
        signedParams.format = format
      if (q !== undefined)
        signedParams.q = q
      if (dpr !== undefined)
        signedParams.dpr = dpr
    }
    catch {
      return errorResponse('Invalid transform parameters', 400)
    }

    const verification = verifyImageTransformDetailed(safePath, expires, sig, options.secret, {
      now: getNow(),
      params: signedParams,
    })

    if (!verification.valid) {
      if (verification.reason === 'expired')
        return errorResponse('Transform URL expired', 410)

      return errorResponse('Invalid transform signature', 403)
    }

    const dpr = signedParams.dpr ?? 1
    const effectiveWidth = signedParams.w !== undefined
      ? Math.min(Math.max(1, Math.round(signedParams.w * dpr)), maxWidth)
      : undefined
    const effectiveHeight = signedParams.h !== undefined
      ? Math.min(Math.max(1, Math.round(signedParams.h * dpr)), maxHeight)
      : undefined

    const normalizedParams: NormalizedImageTransformParams = {
      w: effectiveWidth,
      h: effectiveHeight,
      fit: signedParams.fit ?? 'inside',
      format: signedParams.format,
      q: signedParams.q ?? 82,
      dpr,
    }

    const resolved = await options.resolveSource(safePath, request)
    if (resolved === null || resolved === undefined)
      return errorResponse('Image not found', 404)

    let sourceBytes: Uint8Array

    if (typeof resolved === 'string') {
      try {
        const info = await stat(resolved)
        if (info.size > maxSourceBytes)
          return errorResponse('Source image exceeds maximum size', 413)

        sourceBytes = new Uint8Array(await readFile(resolved))
      }
      catch {
        return errorResponse('Image not found', 404)
      }
    }
    else {
      sourceBytes = resolved
    }

    if (sourceBytes.byteLength > maxSourceBytes)
      return errorResponse('Source image exceeds maximum size', 413)

    let result: ImageTransformResult

    try {
      result = await transformFn(sourceBytes, normalizedParams, request)
    }
    catch (err) {
      if (err instanceof ImageTransformRejection)
        return errorResponse(err.message, err.status)

      throw err
    }

    const rawMimeType = result.mimeType
      ?? (result.format ? FORMAT_MIME[result.format] : undefined)
      ?? (normalizedParams.format ? FORMAT_MIME[normalizedParams.format] : undefined)
    const mimeType = rawMimeType ? rawMimeType.split(';')[0]!.trim().toLowerCase() : ''
    if (!ALLOWED_RESPONSE_MIMES.has(mimeType))
      return errorResponse('Unsupported image media type', 415)

    const etag = result.etag
      ? (result.etag.startsWith('"') ? result.etag : `"${result.etag}"`)
      : `"${createHash('sha256').update(result.bytes).digest('hex').slice(0, 32)}"`

    const headers = new Headers({
      'Content-Type': mimeType,
      'Content-Length': String(result.bytes.byteLength),
      'Cache-Control': cacheControl,
      'ETag': etag,
      'Vary': 'Accept',
      'X-Content-Type-Options': 'nosniff',
    })
    if (result.width !== undefined)
      headers.set('X-Image-Width', String(result.width))
    if (result.height !== undefined)
      headers.set('X-Image-Height', String(result.height))

    const ifNoneMatch = request.headers.get('if-none-match')
    if (ifNoneMatch && ifNoneMatch.split(',').some(tag => tag.trim() === etag || tag.trim() === '*'))
      return new Response(null, { status: 304, headers })

    return new Response(request.method === 'HEAD' ? null : (result.bytes as BodyInit), {
      status: 200,
      headers,
    })
  }
}
