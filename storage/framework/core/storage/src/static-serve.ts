import { createHash } from 'node:crypto'
import { basename, extname } from 'node:path'

/**
 * Optional knobs for {@link serveFile}.
 */
export interface ServeFileOptions {
  /**
   * Override the response Content-Type. Defaults to Bun's MIME detection
   * (which falls back to `application/octet-stream` for unknown types).
   */
  contentType?: string
  /**
   * Force a specific Cache-Control header. When omitted the function
   * picks one based on whether the path looks fingerprinted (immutable
   * long-cache) or not (short cache, must-revalidate).
   */
  cacheControl?: string
  /**
   * `max-age` for the non-fingerprinted branch. Default 300s (5 min) —
   * long enough to absorb a refresh storm, short enough that a code-push
   * propagates quickly.
   */
  defaultMaxAge?: number
  /**
   * Set to `false` to skip the ETag computation entirely (useful when
   * you've layered another cache in front and don't want the cost).
   */
  etag?: boolean
}

/**
 * In-process cache of `(path -> { version, etag })`. Keeps us from
 * re-hashing the same file on every request. Device, inode, size and
 * full-precision modification/change times identify each file version.
 *
 * Bounded loosely via a simple FIFO eviction at 5k entries — anything
 * larger than that suggests you should be serving from a CDN, not Bun.
 */
const etagCache = new Map<string, { version: string, etag: string, weak: boolean }>()
const ETAG_CACHE_MAX = 5_000

/**
 * A fingerprinted file name: `.<8+ hex chars>.<ext>`, with a letter among them.
 * Digits alone are a date or a build number (`report.20261226.pdf`), whose
 * content can change under the same name. The rare digest without a letter is
 * only cached for less long.
 */
const FINGERPRINTED = /\.(?=[a-f0-9]*[a-f])[a-f0-9]{8,}\./

/**
 * Serve a static file with production-grade cache headers:
 *   - Strong ETag (sha256, first 16 hex chars) computed once per
 *     `(path, file version)` and cached in-process.
 *   - `Last-Modified` from the file's mtime.
 *   - 304 Not Modified on GET/HEAD when `If-None-Match` names the ETag
 *     (or is `*`), or, only when no `If-None-Match` was sent, when
 *     `If-Modified-Since` is at or after the mtime's second.
 *   - `Cache-Control: public, max-age=31536000, immutable` for paths
 *     that look fingerprinted (e.g. `/_assets/foo.abc12345.js`).
 *   - `Cache-Control: public, max-age=300, must-revalidate` for
 *     everything else.
 *
 * Returns a `404` if the file doesn't exist. Other read errors propagate.
 *
 * @example
 * ```ts
 * import { serveFile } from '@stacksjs/storage'
 * import { resolve } from 'node:path'
 *
 * route.get('/assets/:path', async (req) => {
 *   const url = new URL(req.url)
 *   // url.pathname is e.g. /assets/app.abc12345.js
 *   const filePath = resolve('./public', url.pathname.replace(/^\//, ''))
 *   return serveFile(req, filePath)
 * })
 * ```
 */
export async function serveFile(
  req: Request,
  filePath: string,
  options: ServeFileOptions = {},
): Promise<Response> {
  const file = Bun.file(filePath)
  const stat = await file.stat().catch(() => null)
  if (!stat || !stat.isFile())
    return new Response('Not Found', { status: 404 })

  // Bun.file().stat() returns Node-style stats. Prefer `mtimeMs` (number)
  // when present, fall back to `mtime` (Date) — Bun has shipped both at
  // various points and we want this to work across versions.
  const mtimeMs = Math.floor(
    typeof stat.mtimeMs === 'number'
      ? stat.mtimeMs
      : stat.mtime?.getTime() ?? Date.now(),
  )
  const lastModified = new Date(mtimeMs).toUTCString()
  const contentType = options.contentType || file.type || guessMime(filePath)

  // Cache the digest by path and file version, including replacements
  // that preserve modification time.
  let etag: { value: string, weak: boolean } | undefined

  if (options.etag !== false) {
    // A timestamp-preserving deploy can change content without changing
    // mtime or size. Keep inode and full-precision ctime in the cache version.
    const version = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
    etag = await computeEtag(filePath, version, file, stat.size)
  }

  // 304 Not Modified, evaluated as RFC 9110 section 13.2.2 orders it, and
  // only for GET and HEAD.
  if (req.method === 'GET' || req.method === 'HEAD') {
    const headers = (): Headers => buildHeaders({ etag, lastModified, contentType, filePath, options, omitContentType: true })
    const ifNoneMatch = req.headers.get('if-none-match')

    if (ifNoneMatch !== null) {
      if (noneMatchHits(ifNoneMatch, etag?.value))
        return new Response(null, { status: 304, headers: headers() })
    }
    else {
      const ifModifiedSince = req.headers.get('if-modified-since')
      const sinceMs = ifModifiedSince ? Date.parse(ifModifiedSince) : Number.NaN
      if (!Number.isNaN(sinceMs) && Math.floor(mtimeMs / 1000) * 1000 <= sinceMs)
        return new Response(null, { status: 304, headers: headers() })
    }
  }

  const responseHeaders = buildHeaders({ etag, lastModified, contentType, filePath, options, contentLength: stat.size })
  if (req.method === 'HEAD')
    return new Response(null, { status: 200, headers: responseHeaders })

  return new Response(file, {
    status: 200,
    headers: responseHeaders,
  })
}

interface BuildHeadersInput {
  etag?: { value: string, weak: boolean }
  lastModified: string
  contentType: string
  filePath: string
  options: ServeFileOptions
  omitContentType?: boolean
  contentLength?: number
}

function buildHeaders(input: BuildHeadersInput): Headers {
  const h = new Headers()
  if (!input.omitContentType)
    h.set('Content-Type', input.contentType)
  if (input.contentLength !== undefined)
    h.set('Content-Length', String(input.contentLength))
  h.set('Last-Modified', input.lastModified)
  if (input.etag)
    h.set('ETag', input.etag.weak ? `W/"${input.etag.value}"` : `"${input.etag.value}"`)
  h.set('Cache-Control', input.options.cacheControl || pickCacheControl(input.filePath, input.options))
  // Static assets are safe to share — explicitly say so for proxies that
  // default to `private` when the auth header was on the request.
  h.set('Vary', 'Accept-Encoding')
  return h
}

function pickCacheControl(filePath: string, options: ServeFileOptions): string {
  // The name only: a release directory may be named after a digest.
  if (FINGERPRINTED.test(basename(filePath)))
    return 'public, max-age=31536000, immutable'

  const maxAge = options.defaultMaxAge ?? 300
  return `public, max-age=${maxAge}, must-revalidate`
}

const STREAMING_ETAG_LIMIT = 16 * 1024 * 1024

async function computeEtag(filePath: string, version: string, file: ReturnType<typeof Bun.file>, size: number): Promise<{ value: string, weak: boolean }> {
  const cached = etagCache.get(filePath)
  if (cached && cached.version === version)
    return { value: cached.etag, weak: cached.weak }

  let value: string
  let weak: boolean

  if (size > STREAMING_ETAG_LIMIT) {
    // Metadata-derived ETags must be marked weak per RFC 9110 §8.8.3.
    value = createHash('sha256').update(`${filePath}:${version}`).digest('hex').slice(0, 16)
    weak = true
  }
  else {
    const hash = createHash('sha256')
    for await (const chunk of file.stream())
      hash.update(chunk)
    value = hash.digest('hex').slice(0, 16)
    weak = false
  }

  // FIFO eviction — drop the oldest insertion when full. Map iteration
  // order is insertion order in JS so `keys().next()` gives us the
  // oldest. Cheap and good enough for a per-process cache.
  if (etagCache.size >= ETAG_CACHE_MAX) {
    const firstKey = etagCache.keys().next().value
    if (firstKey !== undefined) etagCache.delete(firstKey)
  }

  etagCache.set(filePath, { version, etag: value, weak })
  return { value, weak }
}

/**
 * Whether an `If-None-Match` value names the current representation: `*`, or
 * any entry of the list by weak comparison, which is what the header uses.
 * With ETags switched off there is nothing to match but `*`.
 */
function noneMatchHits(header: string, etag: string | undefined): boolean {
  const value = header.trim()
  if (value === '*')
    return true
  if (!etag)
    return false

  return value.split(',').some((entry) => {
    let tag = entry.trim()
    if (tag.startsWith('W/'))
      tag = tag.slice(2)
    if (tag.startsWith('"') && tag.endsWith('"'))
      tag = tag.slice(1, -1)
    return tag === etag
  })
}

/** Tiny MIME fallback for a handful of common extensions Bun.file may not type. */
function guessMime(filePath: string): string {
  const ext = extname(filePath).toLowerCase()

  switch (ext) {
    case '.js':
    case '.mjs':
    case '.cjs': return 'application/javascript; charset=utf-8'
    case '.css': return 'text/css; charset=utf-8'
    case '.html':
    case '.htm': return 'text/html; charset=utf-8'
    case '.json': return 'application/json; charset=utf-8'
    case '.svg': return 'image/svg+xml'
    case '.webp': return 'image/webp'
    case '.png': return 'image/png'
    case '.jpg':
    case '.jpeg': return 'image/jpeg'
    case '.gif': return 'image/gif'
    case '.ico': return 'image/x-icon'
    case '.woff': return 'font/woff'
    case '.woff2': return 'font/woff2'
    case '.ttf': return 'font/ttf'
    case '.txt': return 'text/plain; charset=utf-8'
    case '.wasm': return 'application/wasm'
    case '.map': return 'application/json; charset=utf-8'
    default: return 'application/octet-stream'
  }
}
