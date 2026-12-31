import type { EnhancedRequest, MiddlewareHandler as BunMiddlewareHandler, NextFunction } from '@stacksjs/bun-router'

export type ApiVersionStrategy = 'uri' | 'header' | 'accept'

export interface RouteDeprecationOptions {
  /** Date/timestamp when this endpoint/version was deprecated (RFC 9745 `Deprecation: @<unix>`). */
  since?: string | Date | number
  /** Scheduled removal date/timestamp (RFC 8594 `Sunset: <HTTP-date>`). */
  sunset?: string | Date | number
  /** Replacement URL or path emitted in `Link: <successor>; rel="successor-version"`. */
  successor?: string
  /** Documentation URL emitted in `Link: <docsUrl>; rel="deprecation"`. */
  docsUrl?: string
  /** Optional human-readable deprecation note (exposed in OpenAPI metadata). */
  message?: string
}

export interface ResolvedRouteDeprecation {
  deprecated: true
  since?: string
  sinceUnix?: number
  sunset?: string
  sunsetHttpDate?: string
  successor?: string
  docsUrl?: string
  message?: string
}

export interface ApiVersionMiddlewareOptions {
  /** Where to read the requested API version from (`'uri' | 'header' | 'accept'`). */
  strategy: ApiVersionStrategy
  /** Header name when `strategy === 'header'`. Default: `'X-API-Version'`. */
  header?: string
  /** Accept header parameter name when `strategy === 'accept'`. Default: `'version'`. */
  acceptParam?: string
  /** Optional URI prefix before the version segment when `strategy === 'uri'` (e.g. `'/api'`). */
  uriPrefix?: string
  /** Fallback version when the request omits one. */
  defaultVersion?: string
  /** Allowlist of supported versions (e.g. `['v1', 'v2']`). */
  supported?: readonly string[]
  /** Versions to mark as deprecated with RFC 9745/8594 response headers. */
  deprecated?: Record<string, RouteDeprecationOptions | true>
  /** Reject unsupported versions with `400 Bad Request` (default: `true` when `supported` is provided). */
  rejectUnsupported?: boolean
}

const CONTEXT_STORAGE_KEY = Symbol.for('stacks.utils.contextStorage')

function setSharedContextValue(key: string, value: unknown): void {
  try {
    const storage = (globalThis as Record<symbol, unknown>)[CONTEXT_STORAGE_KEY] as
      | { getStore?: () => { data?: Record<string, unknown> } | undefined }
      | undefined
    const store = storage?.getStore?.()
    if (store?.data && typeof store.data === 'object')
      store.data[key] = value
  }
  catch {
    // Context propagation is best-effort.
  }
}

function parseTimestamp(value: string | Date | number | undefined): Date | null {
  if (value === undefined || value === null)
    return null
  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? null : value

  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      return null
    // Treat values under 1e12 as Unix seconds, >= 1e12 as Unix milliseconds.
    const ms = Math.abs(value) < 1e12 ? value * 1000 : value
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? null : d
  }

  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed)
      return null
    if (/^\d+$/.test(trimmed))
      return parseTimestamp(Number(trimmed))

    const d = new Date(trimmed)
    return Number.isNaN(d.getTime()) ? null : d
  }

  return null
}

/**
 * Normalize user-supplied deprecation options into RFC 9745 (`Deprecation`) and
 * RFC 8594 (`Sunset` / `Link`) ready metadata.
 */
export function normalizeDeprecation(options?: RouteDeprecationOptions | true): ResolvedRouteDeprecation {
  if (!options || options === true)
    return { deprecated: true }

  const sinceDate = parseTimestamp(options.since)
  const sunsetDate = parseTimestamp(options.sunset)

  const resolved: ResolvedRouteDeprecation = {
    deprecated: true,
    ...(sinceDate ? { since: sinceDate.toISOString(), sinceUnix: Math.floor(sinceDate.getTime() / 1000) } : {}),
    ...(sunsetDate ? { sunset: sunsetDate.toISOString(), sunsetHttpDate: sunsetDate.toUTCString() } : {}),
    ...(options.successor?.trim() ? { successor: options.successor.trim() } : {}),
    ...(options.docsUrl?.trim() ? { docsUrl: options.docsUrl.trim() } : {}),
    ...(options.message?.trim() ? { message: options.message.trim() } : {}),
  }

  return resolved
}

/**
 * Apply RFC 9745 `Deprecation`, RFC 8594 `Sunset`, and `Link` headers to a
 * mutable `Headers` instance.
 */
export function applyDeprecationHeaders(headers: Headers, deprecation: ResolvedRouteDeprecation): void {
  if (!headers.has('Deprecation')) {
    headers.set(
      'Deprecation',
      deprecation.sinceUnix !== undefined ? `@${deprecation.sinceUnix}` : 'true',
    )
  }

  if (deprecation.sunsetHttpDate && !headers.has('Sunset')) {
    headers.set('Sunset', deprecation.sunsetHttpDate)
  }

  const links: string[] = []
  if (deprecation.successor)
    links.push(`<${deprecation.successor}>; rel="successor-version"`)
  if (deprecation.docsUrl)
    links.push(`<${deprecation.docsUrl}>; rel="deprecation"`)

  if (links.length > 0) {
    const existing = headers.get('Link')
    const combined = existing ? `${existing}, ${links.join(', ')}` : links.join(', ')
    headers.set('Link', combined)
  }
}

/**
 * Attach deprecation headers to a `Response`, cloning headers if the response
 * headers are immutable.
 */
export function withDeprecationHeaders(response: Response, deprecation: ResolvedRouteDeprecation): Response {
  return withVersionHeaders(response, undefined, deprecation)
}

function withVersionHeaders(response: Response, vary?: string, deprecation?: ResolvedRouteDeprecation): Response {
  const existing = vary ? response.headers.get('Vary')?.toLowerCase().split(',').map(name => name.trim()) : undefined
  const append = vary && !existing?.includes('*') && !existing?.includes(vary.toLowerCase())
  if (!append && !deprecation)
    return response

  function apply(headers: Headers): void {
    if (append && vary)
      headers.append('Vary', vary)
    if (deprecation)
      applyDeprecationHeaders(headers, deprecation)
  }

  try {
    apply(response.headers)
    return response
  }
  catch {
    const headers = new Headers(response.headers)
    apply(headers)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
}

/**
 * Normalize an API version label to a URI path prefix segment (e.g. `'v1'` -> `'/v1'`, `'2'` -> `'/v2'`).
 */
export function normalizeVersionPrefix(version: string): string {
  const trimmed = version.trim().replace(/^\/+|\/+$/g, '')
  if (!trimmed)
    return ''

  return /^\d+(?:\.\d+)?$/.test(trimmed) ? `/v${trimmed}` : `/${trimmed}`
}

const ACCEPT_VENDOR_VERSION_RE = /application\/vnd\.[a-z0-9_.-]+\.(v\d+(?:\.\d+)?)\+/i
const acceptParamRegexCache = new Map<string, RegExp>()
const MAX_ACCEPT_PARAM_REGEX_CACHE = 64

function getAcceptParamRegex(paramName: string): RegExp {
  let cached = acceptParamRegexCache.get(paramName)

  if (!cached) {
    const escapedParam = paramName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    cached = new RegExp(`;\\s*${escapedParam}\\s*=\\s*"?([^";,\\s]+)"?`, 'i')

    if (acceptParamRegexCache.size >= MAX_ACCEPT_PARAM_REGEX_CACHE) {
      const oldest = acceptParamRegexCache.keys().next().value
      if (oldest !== undefined)
        acceptParamRegexCache.delete(oldest)
    }

    acceptParamRegexCache.set(paramName, cached)
  }

  return cached
}

/**
 * Extract the requested API version from a `Request` according to the configured strategy.
 */
export function extractApiVersion(req: Request, options: ApiVersionMiddlewareOptions): string | undefined {
  let detected: string | undefined

  if (options.strategy === 'uri') {
    let pathname = ''

    try {
      pathname = new URL(req.url).pathname
    }
    catch {
      pathname = req.url
    }

    const prefix = options.uriPrefix ? `/${options.uriPrefix.replace(/^\/+|\/+$/g, '')}` : ''
    let rest = pathname

    if (prefix && (rest === prefix || rest.startsWith(`${prefix}/`))) {
      rest = rest.slice(prefix.length)
    }
    else if (!prefix && (rest === '/api' || rest.startsWith('/api/'))) {
      rest = rest.slice(4)
    }

    const match = /^\/(v\d+(?:\.\d+)?)(?:\/|$)/i.exec(rest)
    if (match?.[1])
      detected = match[1].toLowerCase()
  }
  else if (options.strategy === 'header') {
    const headerName = options.header ?? 'X-API-Version'
    const raw = req.headers.get(headerName)?.trim()
    if (raw)
      detected = raw
  }
  else if (options.strategy === 'accept') {
    const accept = req.headers.get('accept') ?? ''
    const paramName = options.acceptParam ?? 'version'
    const paramRe = getAcceptParamRegex(paramName)
    const paramMatch = paramRe.exec(accept)

    if (paramMatch?.[1]) {
      detected = paramMatch[1].trim()
    }
    else {
      // Vendor media type convention: `application/vnd.stacks.v2+json`
      const vendorMatch = ACCEPT_VENDOR_VERSION_RE.exec(accept)
      if (vendorMatch?.[1])
        detected = vendorMatch[1].toLowerCase()
    }
  }

  return detected ?? options.defaultVersion
}

/**
 * Create an API versioning middleware supporting URI path segments, custom
 * headers (`X-API-Version`), or `Accept` header parameters / vendor media types.
 *
 * Stamps `req.apiVersion`, writes `apiVersion` into the unified `Context` store,
 * optionally enforces an allowlist of `supported` versions, and emits RFC 9745 /
 * RFC 8594 `Deprecation`, `Sunset`, and `Link` headers for deprecated versions.
 */
export function createApiVersionMiddleware(options: ApiVersionMiddlewareOptions): BunMiddlewareHandler {
  const vary = options.strategy === 'accept' ? 'Accept' : options.strategy === 'header' ? options.header ?? 'X-API-Version' : undefined
  const supportedSet = options.supported ? new Set(options.supported) : null
  const rejectUnsupported = options.rejectUnsupported ?? true
  const deprecatedMap = new Map<string, ResolvedRouteDeprecation>()

  if (options.deprecated) {
    for (const [ver, dep] of Object.entries(options.deprecated))
      deprecatedMap.set(ver, normalizeDeprecation(dep))
  }

  return async (req: EnhancedRequest, next: NextFunction): Promise<Response | null> => {
    const version = extractApiVersion(req as unknown as Request, options)

    if (supportedSet && rejectUnsupported && (!version || !supportedSet.has(version))) {
      return Response.json(
        {
          error: 'Unsupported API Version',
          message: version
            ? `API version "${version}" is not supported.`
            : 'An API version is required.',
          supported: [...supportedSet],
        },
        { status: 400, headers: vary ? { Vary: vary } : undefined },
      )
    }

    if (version !== undefined) {
      req.apiVersion = version
      setSharedContextValue('apiVersion', version)
    }

    const response = await next()
    if (!response)
      return response

    const deprecation = version ? deprecatedMap.get(version) : undefined
    return withVersionHeaders(response, vary, deprecation)
  }
}
