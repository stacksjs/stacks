import type { ResizeFit } from 'ts-images'
import type { ImageFormat } from './index'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { decode, encode, resize } from 'ts-images'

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

export interface VerifyImageTransformResult {
  valid: boolean
  reason?: 'missing' | 'invalid' | 'expired'
}

export interface ImageTransformResult {
  bytes: Uint8Array
  mimeType?: string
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
  now?: () => number
}

const VALID_FITS = new Set<ResizeFit>(['cover', 'contain', 'fill', 'inside', 'outside'])
const VALID_FORMATS = new Set<ImageFormat>(['avif', 'webp', 'jpeg', 'png'])
const FORMAT_MIME: Record<ImageFormat, string> = {
  avif: 'image/avif',
  webp: 'image/webp',
  jpeg: 'image/jpeg',
  png: 'image/png',
}
const CANONICAL_PARAM_KEYS: readonly (keyof ImageTransformParams)[] = ['dpr', 'fit', 'format', 'h', 'q', 'w']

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

  const secret = options.secret ?? process.env.IMAGE_SIGNING_SECRET ?? process.env.APP_KEY
  if (!secret)
    throw new Error('signedImageUrl requires a signing secret (pass options.secret or set IMAGE_SIGNING_SECRET / APP_KEY)')

  const normalizedPath = normalizeSigningPath(path)
  if (!normalizedPath)
    throw new TypeError('Image path must not be empty')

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
  if (!rawRelative || rawRelative.includes('\0') || rawRelative.includes('\\'))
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
      || decoded.includes('\0')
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
): Promise<ImageTransformResult> {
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

/**
 * Create an HTTP Request handler for signed on-the-fly image transforms.
 * Verifies signature & expiry (403/410), guards path traversal (400),
 * clamps dimensions to maxWidth/maxHeight, runs the transform pipeline,
 * and returns the response with ETag & immutable Cache-Control headers.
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
  const getNow = options.now ?? (() => Date.now())
  const transformFn = options.transform ?? defaultTransformPipeline

  return async (request: Request): Promise<Response> => {
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } })

    const url = new URL(request.url)

    // Guard path traversal on both raw URL path and decoded segments
    const rawPathname = url.pathname
    if (/(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(rawPathname))
      return new Response('Invalid image path', { status: 400 })

    const safePath = extractSafeImagePath(rawPathname, prefix)
    if (!safePath)
      return new Response('Invalid image path', { status: 400 })

    const search = url.searchParams
    const sig = search.get('sig') ?? ''
    const rawExpires = search.get('expires')
    if (!sig || !rawExpires || !/^-?\d+$/.test(rawExpires))
      return new Response('Forbidden', { status: 403 })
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
      return new Response('Invalid transform parameters', { status: 400 })
    }

    const verification = verifyImageTransformDetailed(safePath, expires, sig, options.secret, {
      now: getNow(),
      params: signedParams,
    })

    if (!verification.valid) {
      if (verification.reason === 'expired')
        return new Response('Transform URL expired', { status: 410 })
      return new Response('Invalid transform signature', { status: 403 })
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
      return new Response('Image not found', { status: 404 })

    let sourceBytes: Uint8Array
    if (typeof resolved === 'string') {
      try {
        sourceBytes = new Uint8Array(await readFile(resolved))
      }
      catch {
        return new Response('Image not found', { status: 404 })
      }
    }
    else {
      sourceBytes = resolved
    }

    const result = await transformFn(sourceBytes, normalizedParams, request)
    const etag = result.etag
      ? (result.etag.startsWith('"') ? result.etag : `"${result.etag}"`)
      : `"${createHash('sha256').update(result.bytes).digest('hex').slice(0, 32)}"`

    const mimeType = result.mimeType
      ?? (result.format ? FORMAT_MIME[result.format] : undefined)
      ?? (normalizedParams.format ? FORMAT_MIME[normalizedParams.format] : 'application/octet-stream')

    const headers = new Headers({
      'Content-Type': mimeType,
      'Content-Length': String(result.bytes.byteLength),
      'Cache-Control': cacheControl,
      'ETag': etag,
      'Vary': 'Accept',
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
