import { createHash } from 'node:crypto'
import { Middleware } from '@stacksjs/router'

export interface SetCacheHeadersOptions {
  public?: boolean
  private?: boolean
  noCache?: boolean
  noStore?: boolean
  mustRevalidate?: boolean
  immutable?: boolean
  maxAge?: number
  sMaxAge?: number
  staleWhileRevalidate?: number
  staleIfError?: number
  /** Compute a weak ETag over the response body and evaluate `If-None-Match` / `If-Match`. */
  etag?: boolean
  /** Use a strong ETag instead of a weak `W/` ETag. Default: false. */
  strongEtag?: boolean
}

/**
 * Parse Laravel-style `cache.headers` parameter string such as:
 * `'public;max_age=2628000;etag'` or `'private,no_cache,must_revalidate'`.
 */
export function parseCacheHeaderDirectives(param?: string): SetCacheHeadersOptions {
  if (!param || !param.trim())
    return {}

  const options: SetCacheHeadersOptions = {}
  const tokens = param.split(/[;,]/).map(t => t.trim()).filter(Boolean)

  for (const token of tokens) {
    const eqIdx = token.indexOf('=')
    const rawKey = (eqIdx === -1 ? token : token.slice(0, eqIdx)).trim().toLowerCase().replace(/-/g, '_')
    const rawVal = eqIdx === -1 ? undefined : token.slice(eqIdx + 1).trim()

    switch (rawKey) {
      case 'public':
        options.public = true
        break
      case 'private':
        options.private = true
        break
      case 'no_cache':
        options.noCache = true
        break
      case 'no_store':
        options.noStore = true
        break
      case 'must_revalidate':
        options.mustRevalidate = true
        break
      case 'immutable':
        options.immutable = true
        break
      case 'etag':
        options.etag = rawVal !== 'false'
        break
      case 'strong_etag':
        options.etag = true
        options.strongEtag = true
        break
      case 'max_age': {
        const n = Number(rawVal)
        if (Number.isFinite(n) && n >= 0)
          options.maxAge = Math.floor(n)
        break
      }
      case 's_maxage': {
        const n = Number(rawVal)
        if (Number.isFinite(n) && n >= 0)
          options.sMaxAge = Math.floor(n)
        break
      }
      case 'stale_while_revalidate': {
        const n = Number(rawVal)
        if (Number.isFinite(n) && n >= 0)
          options.staleWhileRevalidate = Math.floor(n)
        break
      }
      case 'stale_if_error': {
        const n = Number(rawVal)
        if (Number.isFinite(n) && n >= 0)
          options.staleIfError = Math.floor(n)
        break
      }
    }
  }

  return options
}

/**
 * Format a `Cache-Control` header value from options.
 */
export function buildCacheControlHeader(options: SetCacheHeadersOptions): string | null {
  const parts: string[] = []

  if (options.noStore) {
    parts.push('no-store')
  }
  else {
    if (options.public)
      parts.push('public')
    else if (options.private)
      parts.push('private')
    if (options.noCache)
      parts.push('no-cache')
    if (options.maxAge !== undefined)
      parts.push(`max-age=${options.maxAge}`)
    if (options.sMaxAge !== undefined)
      parts.push(`s-maxage=${options.sMaxAge}`)
    if (options.staleWhileRevalidate !== undefined)
      parts.push(`stale-while-revalidate=${options.staleWhileRevalidate}`)
    if (options.staleIfError !== undefined)
      parts.push(`stale-if-error=${options.staleIfError}`)
    if (options.mustRevalidate)
      parts.push('must-revalidate')
    if (options.immutable)
      parts.push('immutable')
  }

  return parts.length > 0 ? parts.join(', ') : null
}

function stripWeakPrefix(tag: string): string {
  const trimmed = tag.trim()
  return trimmed.startsWith('W/') || trimmed.startsWith('w/') ? trimmed.slice(2) : trimmed
}

/**
 * RFC 9110 §8.8.3.2 entity-tag comparison.
 * - `weak = true` (used for `If-None-Match` on GET/HEAD): ignores `W/` prefix.
 * - `weak = false` (used for `If-Match`): requires both tags to be strong and byte-identical.
 */
export function etagListMatches(headerValue: string | null, currentEtag: string, weak: boolean): boolean {
  if (!headerValue)
    return false

  const trimmed = headerValue.trim()
  if (!trimmed)
    return false
  if (trimmed === '*')
    return true

  // Commas are legal within quoted opaque tags. A wildcard must stand alone.
  const candidates = trimmed.matchAll(/(?:^|,)\s*((?:W\/)?"[^"]*")\s*(?=,|$)/gi)
  const currentIsWeak = currentEtag.startsWith('W/') || currentEtag.startsWith('w/')
  const currentOpaque = stripWeakPrefix(currentEtag)

  for (const match of candidates) {
    const candidate = match[1]!

    if (weak) {
      if (stripWeakPrefix(candidate) === currentOpaque)
        return true
    }
    else {
      const candidateIsWeak = candidate.startsWith('W/') || candidate.startsWith('w/')
      if (!candidateIsWeak && !currentIsWeak && candidate === currentEtag)
        return true
    }
  }

  return false
}

/**
 * Apply `Cache-Control`, `ETag`, `304 Not Modified`, and `412 Precondition Failed`
 * semantics to a Response.
 */
export async function applySetCacheHeaders(
  request: Request,
  response: Response,
  options: SetCacheHeadersOptions = {},
): Promise<Response> {
  const method = request.method.toUpperCase()
  const headers = new Headers(response.headers)

  const cacheControl = buildCacheControlHeader(options)
  if (cacheControl && (response.status < 400 || options.noStore || options.private))
    headers.set('Cache-Control', cacheControl)

  // Conditional headers must not turn redirects or failures into 304/412.
  if (!response.ok)
    return cacheControl ? new Response(response.body, { status: response.status, statusText: response.statusText, headers }) : response

  let bodyBytes: Uint8Array | null = null
  let etag = headers.get('etag')

  // A range cannot identify the complete representation, and event streams may never finish.
  const partial = response.status === 206 || headers.has('content-range')
  const eventStream = /^text\/event-stream\s*(?:;|$)/i.test(headers.get('content-type') ?? '')

  if (options.etag && !etag && response.body && !partial && !eventStream) {
    bodyBytes = new Uint8Array(await response.arrayBuffer())
    const digest = createHash('sha256').update(bodyBytes).digest('base64url').slice(0, 27)
    etag = options.strongEtag ? `"${digest}"` : `W/"${digest}"`
    headers.set('ETag', etag)
  }

  const ifMatch = request.headers.get('if-match')
  const ifNoneMatch = request.headers.get('if-none-match')
  const failedMatch = ifMatch !== null && etag && !etagListMatches(ifMatch, etag, false)

  if (failedMatch || (etag && etagListMatches(ifNoneMatch, etag, true))) {
    if (!response.bodyUsed)
      void response.body?.cancel().catch(() => {})
    headers.delete('content-length')
    headers.delete('content-encoding')
    headers.delete('content-range')
    headers.delete('content-type')
    if (!failedMatch && (method === 'GET' || method === 'HEAD'))
      return new Response(null, { status: 304, statusText: 'Not Modified', headers })

    return new Response(null, { status: 412, statusText: 'Precondition Failed', headers })
  }

  if (bodyBytes !== null) {
    return new Response(bodyBytes as BodyInit, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

export function createSetCacheHeadersMiddleware(options: SetCacheHeadersOptions | string = {}) {
  const resolved = typeof options === 'string' ? parseCacheHeaderDirectives(options) : options
  return async <TRequest extends Request>(
    request: TRequest,
    next: (req: TRequest) => Promise<Response> | Response,
  ): Promise<Response> => {
    const response = await next(request)
    return await applySetCacheHeaders(request, response, resolved)
  }
}

/**
 * Set Cache Headers Middleware (`cache.headers`)
 *
 * Sets `Cache-Control` and `ETag` headers and handles conditional `304 Not Modified`
 * and `412 Precondition Failed` responses.
 *
 * Example: `route.get('/feed', 'Actions/Feed').middleware('cache.headers:public;max_age=300;etag')`
 */
export default new Middleware({
  name: 'cache.headers',
  priority: 90,

  handle(request) {
    const param = request._middlewareParams?.['cache.headers']
    ;(request as unknown as Record<string, unknown>)._cacheHeadersOptions = parseCacheHeaderDirectives(param)
  },
})
