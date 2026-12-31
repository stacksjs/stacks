/**
 * Default security response headers (stacksjs/stacks#601).
 *
 * Browsers respect these on every response, so the router applies them
 * globally rather than expecting userland to remember a middleware. The
 * production-only headers (HSTS) check `APP_ENV` first, then `NODE_ENV`,
 * so they never fire over local `http://localhost` where browsers would
 * happily commit the host to HTTPS-only for a year.
 *
 * To customize, set the same header in your own middleware — `headers.set`
 * here uses the standard Headers API, so a later `.set()` wins.
 *
 * Apps that need to opt out entirely can set
 * `STACKS_SECURITY_HEADERS_DISABLE=true` in the environment; that's the
 * safety hatch for embedding Stacks behind a reverse proxy that already
 * injects its own security headers. Under a compliance profile it is ignored
 * wherever the app is deployed (stacksjs/stacks#3616): the headers are part
 * of what the profile promises.
 *
 * Content-Security-Policy is intentionally NOT set by default — a blanket
 * policy breaks inline STX `<script>`/signal bootstrapping, Stripe iframes,
 * and OAuth popups, so it can't be a safe framework default. Apps that want
 * one set `STACKS_CSP=<policy>` (or `STACKS_CSP_REPORT_ONLY=<policy>` to
 * observe violations first) and the value is emitted verbatim. Under a
 * compliance profile, a JSON response with neither variable set carries
 * `default-src 'none'; frame-ancestors 'none'`: a browser never runs JSON, so
 * the strictest policy breaks nothing, and a response opened as a page can
 * load nothing and cannot be framed.
 */

import type { EnhancedRequest, MiddlewareHandler as BunMiddlewareHandler, NextFunction } from '@stacksjs/bun-router'
import type { CspBuilderOptions } from './csp'
import process from 'node:process'
import { log } from '@stacksjs/logging/runtime'

type CspModule = typeof import('./csp')
let cachedCspModule: CspModule | undefined

function loadCspModule(): CspModule {
  // eslint-disable-next-line ts/no-require-imports
  return cachedCspModule ??= require('./csp') as CspModule
}

const CONFIG_OVERRIDES_KEY = Symbol.for('@stacksjs/config:overrides')
type ComplianceModule = typeof import('@stacksjs/config/compliance')
let cachedComplianceModule: ComplianceModule | undefined
let runtimeComplianceProfile: unknown

function loadComplianceModule(): ComplianceModule {
  // eslint-disable-next-line ts/no-require-imports
  return cachedComplianceModule ??= require('@stacksjs/config/compliance') as ComplianceModule
}

function hasLoadedConfig(): boolean {
  return (globalThis as Record<symbol, unknown>)[CONFIG_OVERRIDES_KEY] !== undefined
}

/**
 * Supply the compliance profile loaded for a programmatic router without
 * pulling the full `@stacksjs/config` graph into memory.
 */
export function setRuntimeComplianceProfile(profile: unknown): void {
  runtimeComplianceProfile = profile
  __resetSecurityHeadersCache()
}

let _isProductionCache: boolean | undefined
let _isDisabledCache: boolean | undefined
let _cspCache: { header: string, value: string } | null | undefined
let _apiCspCache: string | null | undefined
let _headerTemplateCache: Headers | undefined
let _jsonHeaderTemplateCache: Headers | undefined
// Fixed-size warm cache: repeated JSON shapes avoid a native Headers.set(),
// while varied response sizes cannot grow process memory without bound.
interface JsonLengthHeaderTemplates {
  plain: { headers: Headers }
  withRequestId?: { headers: Headers }
  withCsrf?: { headers: Headers }
  withCsrfAndRequestId?: { headers: Headers }
}
interface JsonMetadataHeaderTemplates {
  plain?: { headers: Headers }
  withRequestId?: { headers: Headers }
  withCsrf?: { headers: Headers }
  withCsrfAndRequestId?: { headers: Headers }
}
let _jsonMetadataHeaderTemplates: JsonMetadataHeaderTemplates | undefined
let _jsonLengthHeaderTemplateCache: Map<number, JsonLengthHeaderTemplates> | undefined
let _jsonUncachedLengthHeaderTemplates: JsonMetadataHeaderTemplates | undefined
const JSON_LENGTH_HEADER_CACHE_LIMIT = 64

function isProduction(): boolean {
  if (_isProductionCache !== undefined)
    return _isProductionCache

  const env = (process.env.APP_ENV ?? process.env.NODE_ENV ?? '').toLowerCase()
  _isProductionCache = env === 'production' || env === 'prod' || env === 'live'
  return _isProductionCache
}

// Boot-time env var, never changes at runtime — cache it like isProduction()
// so the per-response path doesn't touch process.env on every request.
function isDisabled(): boolean {
  if (_isDisabledCache !== undefined)
    return _isDisabledCache

  if (runtimeComplianceProfile !== undefined) {
    if (runtimeComplianceProfile === false) {
      _isDisabledCache = process.env.STACKS_SECURITY_HEADERS_DISABLE === 'true'
    }
    else {
      const profile = runtimeComplianceProfile
      if (profile !== 'soc2' && profile !== 'hipaa' && profile !== 'gdpr')
        throw new Error(`[config] compliance.profile must be false, 'soc2', 'hipaa' or 'gdpr', got ${JSON.stringify(profile)}.`)

      _isDisabledCache = loadComplianceModule().securityHeadersDisabled(process.env, profile)
    }
  }
  else if (hasLoadedConfig()) {
    _isDisabledCache = loadComplianceModule().securityHeadersDisabled()
  }
  else {
    _isDisabledCache = process.env.STACKS_SECURITY_HEADERS_DISABLE === 'true'
  }

  if (!_isDisabledCache && process.env.STACKS_SECURITY_HEADERS_DISABLE === 'true')
    log.warn('[security] STACKS_SECURITY_HEADERS_DISABLE is ignored: the compliance profile keeps the security headers on wherever the app is deployed (stacksjs/stacks#3616).')
  return _isDisabledCache
}

// Resolve the opt-in CSP once. Enforcing policy wins over report-only when
// both are set. Returns null when neither env var is configured.
function resolveCsp(): { header: string, value: string } | null {
  if (_cspCache !== undefined)
    return _cspCache

  const enforce = process.env.STACKS_CSP
  const report = process.env.STACKS_CSP_REPORT_ONLY
  if (enforce)
    _cspCache = { header: 'Content-Security-Policy', value: enforce }
  else if (report)
    _cspCache = { header: 'Content-Security-Policy-Report-Only', value: report }
  else
    _cspCache = null
  return _cspCache
}

/** `application/json`, or a `+json` type such as `application/problem+json`. */
const JSON_MEDIA_TYPE = /^\s*application\/(?:[\w.+-]+\+)?json\b/i

/**
 * The policy a compliance profile gives JSON responses when the app set no
 * `STACKS_CSP` or `STACKS_CSP_REPORT_ONLY` of its own, or null
 * (stacksjs/stacks#3616). Pages never get it: their policy is the views
 * server's, from `config.server.security.csp`.
 */
function resolveApiCsp(): string | null {
  if (_apiCspCache !== undefined)
    return _apiCspCache

  if (resolveCsp()) {
    _apiCspCache = null
    return _apiCspCache
  }

  if (runtimeComplianceProfile !== undefined) {
    if (runtimeComplianceProfile === false) {
      _apiCspCache = null
    }
    else {
      const profile = runtimeComplianceProfile
      if (profile !== 'soc2' && profile !== 'hipaa' && profile !== 'gdpr')
        throw new Error(`[config] compliance.profile must be false, 'soc2', 'hipaa' or 'gdpr', got ${JSON.stringify(profile)}.`)

      _apiCspCache = loadComplianceModule().complianceDefault('apiCsp', undefined, false, profile) || null
    }
  }
  else if (hasLoadedConfig()) {
    _apiCspCache = loadComplianceModule().complianceDefault('apiCsp', undefined, false) || null
  }
  else {
    _apiCspCache = null
  }

  return _apiCspCache
}

/**
 * The policy header a JSON response carries, or null (stacksjs/stacks#3616):
 * `STACKS_CSP`, then `STACKS_CSP_REPORT_ONLY`, then a compliance profile's
 * strict policy. `buddy compliance:check` reports it.
 */
export function jsonResponseCsp(): { header: string, value: string } | null {
  const apiCsp = resolveApiCsp()
  return resolveCsp() ?? (apiCsp ? { header: 'Content-Security-Policy', value: apiCsp } : null)
}

/**
 * Apply the default security headers to a Headers instance in-place.
 *
 * Headers applied unconditionally (cheap, no compat risk):
 * - `X-Content-Type-Options: nosniff` — blocks MIME-sniff XSS
 * - `X-Frame-Options: SAMEORIGIN` — clickjacking protection (CSP
 *   `frame-ancestors` is the modern equivalent but XFO still ships)
 * - `Referrer-Policy: strict-origin-when-cross-origin` — modern default
 *
 * Production-only:
 * - `Strict-Transport-Security: max-age=31536000; includeSubDomains` —
 *   tells browsers to commit to HTTPS for a year. Omits `preload` since
 *   that's an irreversible commitment to the browser preload list.
 *
 * Skips overwriting any header that's already set — explicit userland
 * config wins. Skips entirely when `STACKS_SECURITY_HEADERS_DISABLE=true`.
 * `knownMissing` is reserved for router-created responses whose security
 * headers are known to be absent, avoiding redundant native lookups.
 */
export function applySecurityHeaders(headers: Headers, knownMissing = false): void {
  if (isDisabled())
    return

  if (knownMissing || headers.get('X-Content-Type-Options') === null)
    headers.set('X-Content-Type-Options', 'nosniff')

  if (knownMissing || headers.get('X-Frame-Options') === null)
    headers.set('X-Frame-Options', 'SAMEORIGIN')

  if (knownMissing || headers.get('Referrer-Policy') === null)
    headers.set('Referrer-Policy', 'strict-origin-when-cross-origin')

  if (isProduction() && (knownMissing || headers.get('Strict-Transport-Security') === null))
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')

  const csp = resolveCsp()
  if (csp && (knownMissing || headers.get(csp.header) === null))
    headers.set(csp.header, csp.value)

  const apiCsp = resolveApiCsp()
  if (apiCsp && (knownMissing || headers.get('Content-Security-Policy') === null) && JSON_MEDIA_TYPE.test(headers.get('Content-Type') ?? ''))
    headers.set('Content-Security-Policy', apiCsp)
}

/** Add the defaults to a fresh response-init record before Response creation. */
export function applySecurityHeadersToRecord(headers: Record<string, string>): void {
  if (isDisabled())
    return

  headers['X-Content-Type-Options'] = 'nosniff'
  headers['X-Frame-Options'] = 'SAMEORIGIN'
  headers['Referrer-Policy'] = 'strict-origin-when-cross-origin'

  if (isProduction())
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains'

  const csp = resolveCsp()
  if (csp)
    headers[csp.header] = csp.value

  const apiCsp = resolveApiCsp()

  if (apiCsp && !headers['Content-Security-Policy'] && !headers['content-security-policy']
    && JSON_MEDIA_TYPE.test(headers['Content-Type'] ?? headers['content-type'] ?? ''))
    headers['Content-Security-Policy'] = apiCsp
}

function securityHeadersTemplate(): Headers {
  if (!_headerTemplateCache) {
    _headerTemplateCache = new Headers()
    applySecurityHeaders(_headerTemplateCache, true)
  }

  return _headerTemplateCache
}

/** Clone the resolved defaults without rebuilding their JS record each time. */
export function createSecurityHeaders(): Headers {
  return new Headers(securityHeadersTemplate())
}

function jsonSecurityHeadersTemplate(): Headers {
  if (!_jsonHeaderTemplateCache) {
    _jsonHeaderTemplateCache = new Headers(securityHeadersTemplate())
    _jsonHeaderTemplateCache.set('Content-Type', 'application/json;charset=utf-8')
    // A JSON response takes the API policy a compliance profile sets.
    applySecurityHeaders(_jsonHeaderTemplateCache)
  }

  return _jsonHeaderTemplateCache
}

/** Clone the resolved defaults with the invariant JSON content type included. */
export function createJsonSecurityHeaders(): Headers {
  return new Headers(jsonSecurityHeadersTemplate())
}

/** Create an already-serialized JSON response from the cached template. */
export function secureSerializedJsonResponse(body: string, bodyLength?: number, requestId?: string, csrfCookie?: string): Response {
  if (bodyLength === undefined) {
    const templates = _jsonMetadataHeaderTemplates ??= {}
    if (!requestId && !csrfCookie)
      return new Response(body, templates.plain ??= { headers: jsonSecurityHeadersTemplate() })

    if (csrfCookie) {
      const responseInit = requestId
        ? templates.withCsrfAndRequestId ??= { headers: new Headers(jsonSecurityHeadersTemplate()) }
        : templates.withCsrf ??= { headers: new Headers(jsonSecurityHeadersTemplate()) }
      responseInit.headers.set('Set-Cookie', csrfCookie)
      if (requestId)
        responseInit.headers.set('X-Request-ID', requestId)
      return new Response(body, responseInit)
    }

    const responseInit = templates.withRequestId ??= { headers: new Headers(jsonSecurityHeadersTemplate()) }
    if (requestId)
      responseInit.headers.set('X-Request-ID', requestId)
    return new Response(body, responseInit)
  }

  const templates = _jsonLengthHeaderTemplateCache ??= new Map()
  let lengthTemplates = templates.get(bodyLength)

  if (!lengthTemplates && templates.size < JSON_LENGTH_HEADER_CACHE_LIMIT) {
    const headers = new Headers(jsonSecurityHeadersTemplate())
    headers.set('Content-Length', String(bodyLength))
    lengthTemplates = { plain: { headers } }
    templates.set(bodyLength, lengthTemplates)
  }

  if (lengthTemplates) {
    if (csrfCookie) {
      const responseInit = requestId
        ? lengthTemplates.withCsrfAndRequestId ??= { headers: new Headers(lengthTemplates.plain.headers) }
        : lengthTemplates.withCsrf ??= { headers: new Headers(lengthTemplates.plain.headers) }
      responseInit.headers.set('Set-Cookie', csrfCookie)
      if (requestId)
        responseInit.headers.set('X-Request-ID', requestId)
      return new Response(body, responseInit)
    }

    if (!requestId)
      return new Response(body, lengthTemplates.plain)

    const responseInit = lengthTemplates.withRequestId ??= {
      headers: new Headers(lengthTemplates.plain.headers),
    }
    // Response copies Headers synchronously. Updating the private request-ID
    // template before that copy is cheaper than mutating the response.
    responseInit.headers.set('X-Request-ID', requestId)
    return new Response(body, responseInit)
  }

  // Varied payloads outgrow the length cache. Keep just one template per
  // metadata shape for these lengths, and let Response copy the completed
  // headers synchronously instead of materializing and mutating its headers.
  const uncached = _jsonUncachedLengthHeaderTemplates ??= {}
  const responseInit = csrfCookie
    ? requestId
      ? uncached.withCsrfAndRequestId ??= { headers: new Headers(jsonSecurityHeadersTemplate()) }
      : uncached.withCsrf ??= { headers: new Headers(jsonSecurityHeadersTemplate()) }
    : requestId
      ? uncached.withRequestId ??= { headers: new Headers(jsonSecurityHeadersTemplate()) }
      : uncached.plain ??= { headers: new Headers(jsonSecurityHeadersTemplate()) }
  responseInit.headers.set('Content-Length', String(bodyLength))
  if (requestId)
    responseInit.headers.set('X-Request-ID', requestId)
  if (csrfCookie)
    responseInit.headers.set('Set-Cookie', csrfCookie)
  return new Response(body, responseInit)
}

/** Test helper — reset the cached env-derived flags. */
export function __resetSecurityHeadersCache(): void {
  _isProductionCache = undefined
  _isDisabledCache = undefined
  _cspCache = undefined
  _apiCspCache = undefined
  _headerTemplateCache = undefined
  _jsonHeaderTemplateCache = undefined
  _jsonMetadataHeaderTemplates = undefined
  _jsonLengthHeaderTemplateCache = undefined
  _jsonUncachedLengthHeaderTemplates = undefined
}

export type CoopPolicy = 'unsafe-none' | 'same-origin-allow-popups' | 'same-origin' | 'noopener-allow-popups'
export type CorpPolicy = 'same-site' | 'same-origin' | 'cross-origin'
export type CoepPolicy = 'unsafe-none' | 'require-corp' | 'credentialless'

export interface HstsOptions {
  /** Max age in seconds. Default: `31536000` (1 year). */
  maxAge?: number
  /** Emit `; includeSubDomains`. Default: `true`. */
  includeSubDomains?: boolean
  /** Emit `; preload`. Default: `false`. */
  preload?: boolean
}

export type PermissionsPolicyConfig = Record<string, readonly string[] | string | boolean | undefined>

export interface SecurityHeadersMiddlewareOptions {
  /** Structured CSP builder options (with presets & `'nonce'` support), raw header string, or `false` to disable. */
  csp?: CspBuilderOptions | string | false
  /** `Permissions-Policy` header map (e.g. `{ camera: [], geolocation: ['self'] }`) or raw string. */
  permissionsPolicy?: PermissionsPolicyConfig | string
  /** `Cross-Origin-Opener-Policy` header value. */
  coop?: CoopPolicy
  /** `Cross-Origin-Resource-Policy` header value. */
  corp?: CorpPolicy
  /** `Cross-Origin-Embedder-Policy` header value. */
  coep?: CoepPolicy
  /** `Strict-Transport-Security` header config (`true` for default 1-year `includeSubDomains`, `false` to omit). */
  hsts?: boolean | HstsOptions
  /** `Reporting-Endpoints` map (e.g. `{ csp: '/_csp-report' }`) or raw string. */
  reportingEndpoints?: Record<string, string> | string
  /** `Referrer-Policy` header value (default: `'strict-origin-when-cross-origin'`). */
  referrerPolicy?: string | false
  /** `X-Frame-Options` header value (default: `'SAMEORIGIN'`, `false` to omit). */
  xFrameOptions?: string | false
  /** `X-Content-Type-Options` header value (default: `'nosniff'`, `false` to omit). */
  xContentTypeOptions?: 'nosniff' | false
  /** Overwrite headers already set by downstream handlers. Default: `false`. */
  override?: boolean
}

function formatPermissionsPolicy(input: PermissionsPolicyConfig | string): string {
  if (typeof input === 'string')
    return input.trim()

  const parts: string[] = []

  for (const [feature, raw] of Object.entries(input)) {
    if (raw === undefined)
      continue

    const name = feature.trim()
    if (!name)
      continue

    if (raw === false || (Array.isArray(raw) && raw.length === 0)) {
      parts.push(`${name}=()`)
    }
    else if (raw === true || raw === '*') {
      parts.push(`${name}=*`)
    }
    else if (typeof raw === 'string') {
      const token = raw.trim()
      if (!token)
        parts.push(`${name}=()`)
      else if (token === '*' || token === 'self' || token.startsWith('('))
        parts.push(token.startsWith('(') ? `${name}=${token}` : token === '*' ? `${name}=*` : `${name}=(self)`)
      else
        parts.push(`${name}=("${token.replace(/"/g, '')}")`)
    }
    else if (Array.isArray(raw)) {
      const formatted = raw
        .map(v => String(v).trim())
        .filter(Boolean)
        .map(v => (v === 'self' || v === 'src' || v === '*' ? v : `"${v.replace(/"/g, '')}"`))
      parts.push(`${name}=(${formatted.join(' ')})`)
    }
  }

  return parts.join(', ')
}

function formatReportingEndpoints(input: Record<string, string> | string): string {
  if (typeof input === 'string')
    return input.trim()

  const parts: string[] = []

  for (const [name, url] of Object.entries(input)) {
    const cleanName = name.trim()
    const cleanUrl = url.trim().replace(/"/g, '')
    if (cleanName && cleanUrl)
      parts.push(`${cleanName}="${cleanUrl}"`)
  }

  return parts.join(', ')
}

function formatHsts(hsts: boolean | HstsOptions): string | null {
  if (hsts === false)
    return null

  const opts = hsts === true ? {} : hsts
  const maxAge = typeof opts.maxAge === 'number' && Number.isFinite(opts.maxAge) && opts.maxAge >= 0
    ? Math.floor(opts.maxAge)
    : 31_536_000
  let header = `max-age=${maxAge}`
  if (opts.includeSubDomains !== false)
    header += '; includeSubDomains'
  if (opts.preload === true)
    header += '; preload'
  return header
}

/**
 * Fluent/typed browser security headers middleware supporting per-request
 * 128-bit CSP nonces, composable CSP presets (`stx`, `stripe`, `turnstile`,
 * `analytics`), Permissions-Policy, COOP/CORP/COEP browser isolation,
 * HSTS, and Reporting-Endpoints.
 */
export function createSecurityHeadersMiddleware(
  options: SecurityHeadersMiddlewareOptions = {},
): BunMiddlewareHandler {
  const override = options.override === true
  const cspObj = options.csp && typeof options.csp === 'object' ? options.csp : null
  const cspModule = cspObj ? loadCspModule() : undefined
  const needsNonce = Boolean(cspObj && cspModule?.cspOptionsUseNonce(cspObj))
  const shouldStampHtml = Boolean(needsNonce && cspObj?.stampHtmlNonces === true)
  const permissionsHeader = options.permissionsPolicy
    ? formatPermissionsPolicy(options.permissionsPolicy)
    : null
  const reportingHeader = options.reportingEndpoints
    ? formatReportingEndpoints(options.reportingEndpoints)
    : null
  const hstsHeader = options.hsts !== undefined ? formatHsts(options.hsts) : null
  const cspHeaderName = cspObj?.reportOnly
    ? 'Content-Security-Policy-Report-Only'
    : 'Content-Security-Policy'
  const staticCspValue = !needsNonce && options.csp !== false && options.csp !== undefined
    ? (typeof options.csp === 'string' ? options.csp : (cspModule ?? loadCspModule()).buildCspHeader(options.csp))
    : null

  const staticHeaderPairs: Array<[string, string]> = []
  if (options.xContentTypeOptions !== false)
    staticHeaderPairs.push(['X-Content-Type-Options', options.xContentTypeOptions ?? 'nosniff'])
  if (options.xFrameOptions !== false)
    staticHeaderPairs.push(['X-Frame-Options', options.xFrameOptions ?? 'SAMEORIGIN'])
  if (options.referrerPolicy !== false)
    staticHeaderPairs.push(['Referrer-Policy', options.referrerPolicy ?? 'strict-origin-when-cross-origin'])
  if (hstsHeader)
    staticHeaderPairs.push(['Strict-Transport-Security', hstsHeader])
  if (permissionsHeader)
    staticHeaderPairs.push(['Permissions-Policy', permissionsHeader])
  if (options.coop)
    staticHeaderPairs.push(['Cross-Origin-Opener-Policy', options.coop])
  if (options.corp)
    staticHeaderPairs.push(['Cross-Origin-Resource-Policy', options.corp])
  if (options.coep)
    staticHeaderPairs.push(['Cross-Origin-Embedder-Policy', options.coep])
  if (reportingHeader)
    staticHeaderPairs.push(['Reporting-Endpoints', reportingHeader])
  if (staticCspValue)
    staticHeaderPairs.push([cspHeaderName, staticCspValue])

  const setIfAllowed = (headers: Headers, name: string, value: string): void => {
    if (override || headers.get(name) === null)
      headers.set(name, value)
  }

  const applyAll = (headers: Headers, activeNonce: string | undefined): void => {
    for (let i = 0; i < staticHeaderPairs.length; i++) {
      const pair = staticHeaderPairs[i]!
      setIfAllowed(headers, pair[0], pair[1])
    }

    if (needsNonce && cspObj) {
      const cspValue = (cspModule ?? loadCspModule()).buildCspHeader(cspObj, activeNonce)
      if (cspValue)
        setIfAllowed(headers, cspHeaderName, cspValue)
    }
  }

  return async (_req: EnhancedRequest, next: NextFunction): Promise<Response | null> => {
    const execute = async (): Promise<Response | null> => {
      const response = await next()
      if (!response)
        return response

      const activeNonce = needsNonce ? (cspModule ?? loadCspModule()).getCspNonce() : undefined

      if (activeNonce) {
        const contentType = response.headers.get('content-type') ?? ''
        const isHtml = contentType.toLowerCase().includes('text/html')

        if (isHtml && shouldStampHtml) {
          const headers = new Headers(response.headers)
          applyAll(headers, activeNonce)
          const cc = headers.get('cache-control') ?? ''
          if (!/\bno-store\b/i.test(cc))
            headers.set('Cache-Control', 'private, no-store')
          const html = await response.text()
          headers.delete('content-length')
          return new Response((cspModule ?? loadCspModule()).stampHtmlCspNonces(html, activeNonce), {
            status: response.status,
            statusText: response.statusText,
            headers,
          })
        }

        try {
          applyAll(response.headers, activeNonce)

          if (isHtml) {
            const cc = response.headers.get('cache-control') ?? ''
            if (!/\bno-store\b/i.test(cc))
              response.headers.set('Cache-Control', 'private, no-store')
          }

          return response
        }
        catch {
          const headers = new Headers(response.headers)
          applyAll(headers, activeNonce)

          if (isHtml) {
            const cc = headers.get('cache-control') ?? ''
            if (!/\bno-store\b/i.test(cc))
              headers.set('Cache-Control', 'private, no-store')
          }

          return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers,
          })
        }
      }

      // Fast path: mutate headers in-place without cloning Response when mutable.
      try {
        applyAll(response.headers, undefined)
        return response
      }
      catch {
        const headers = new Headers(response.headers)
        applyAll(headers, undefined)
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        })
      }
    }

    return needsNonce ? await (cspModule ?? loadCspModule()).runWithCspNonce(execute) : await execute()
  }
}
