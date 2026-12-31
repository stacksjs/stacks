import process from 'node:process'

const CONFIG_OVERRIDES_KEY = Symbol.for('@stacksjs/config:overrides')
interface CsrfConfig {
  app?: { url?: string }
  auth?: { cookie?: { name?: string }, defaultTokenName?: string }
}
let cachedConfigRuntime: { config?: CsrfConfig } | undefined
let runtimeAppUrl: string | undefined

/**
 * Supply `app.url` for a programmatic router without pulling `@stacksjs/config`
 * into the startup import graph.
 */
export function setRuntimeCsrfAppUrl(url: unknown): void {
  runtimeAppUrl = typeof url === 'string' ? url : undefined
}

function loadedConfig(): CsrfConfig | undefined {
  if ((globalThis as Record<symbol, unknown>)[CONFIG_OVERRIDES_KEY] === undefined)
    return undefined
  // eslint-disable-next-line ts/no-require-imports
  cachedConfigRuntime ??= require('@stacksjs/config/runtime') as { config?: CsrfConfig }
  return cachedConfigRuntime.config ?? {}
}

function readConfiguredAppUrl(): string {
  const config = loadedConfig()
  return config ? config.app?.url ?? '' : runtimeAppUrl ?? ''
}

export const CSRF_COOKIE_NAME = 'X-CSRF-Token'
export const BUILTIN_CSRF_MIDDLEWARE_KEY: symbol = Symbol.for('@stacksjs/router:builtin-csrf-middleware')
const CSRF_HEADER_NAME = 'x-csrf-token'
const BEARER_TOKEN_RE = /^bearer +([^\s\x00-\x1f\x7f]+)$/i
const CSRF_SECURE_TRANSPORT = Symbol.for('@stacksjs/router:csrf-secure-transport')
const CSRF_COOKIE_PREFIX = `${CSRF_COOKIE_NAME}=`
const LEGACY_CSRF_COOKIE_PREFIX = 'csrf-token='
const JOINED_CSRF_COOKIE_PREFIX = `, ${CSRF_COOKIE_PREFIX}`
const JOINED_LEGACY_CSRF_COOKIE_PREFIX = `, ${LEGACY_CSRF_COOKIE_PREFIX}`
const CSRF_COOKIE_SUFFIX = '; Path=/; SameSite=Lax; Max-Age=7200'
const CSRF_COOKIE_SECURE_SUFFIX = `${CSRF_COOKIE_SUFFIX}; Secure`
const TOKEN_BYTES = 32
const TOKEN_HEX_LENGTH = TOKEN_BYTES * 2
const TOKEN_RANDOM_BYTES = Buffer.allocUnsafe(TOKEN_BYTES)
const TOKEN_ENCODER = new TextEncoder()
const LEFT_TOKEN_BYTES = new Uint8Array(TOKEN_HEX_LENGTH)
const RIGHT_TOKEN_BYTES = new Uint8Array(TOKEN_HEX_LENGTH)
let cachedTimingSafeEqual: ((a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => boolean) | undefined

function getTimingSafeEqual(): (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => boolean {
  return cachedTimingSafeEqual ??= (process.getBuiltinModule('node:crypto') as typeof import('node:crypto')).timingSafeEqual
}

/**
 * Constant-time string compare. `===` leaks token length & match-prefix
 * length via timing — `timingSafeEqual` does not.
 */
function safeTokenEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (a.length !== b.length) return false

  try {
    const timingSafeEqual = getTimingSafeEqual()

    if (a.length === TOKEN_HEX_LENGTH) {
      const left = TOKEN_ENCODER.encodeInto(a, LEFT_TOKEN_BYTES)
      const right = TOKEN_ENCODER.encodeInto(b, RIGHT_TOKEN_BYTES)

      if (
        left.read === TOKEN_HEX_LENGTH
        && left.written === TOKEN_HEX_LENGTH
        && right.read === TOKEN_HEX_LENGTH
        && right.written === TOKEN_HEX_LENGTH
      ) {
        return timingSafeEqual(LEFT_TOKEN_BYTES, RIGHT_TOKEN_BYTES)
      }
    }

    return timingSafeEqual(TOKEN_ENCODER.encode(a), TOKEN_ENCODER.encode(b))
  }
  catch {
    return false
  }
}

function hasValidBearerToken(req: Request): boolean {
  const header = req.headers.get('authorization')
  return header !== null && BEARER_TOKEN_RE.test(header.trim())
}

/**
 * Cookies the framework signs a request in with: the auth cookie, the session
 * and remember-me. `@stacksjs/auth` owns the names; they are repeated here so
 * the router's startup graph does not load it.
 */
const CREDENTIAL_COOKIE_NAMES: readonly string[] = ['auth-token', 'session_id', 'stacks_remember']

/**
 * Whether the request carries a cookie that could sign it in by itself.
 *
 * Only such a cookie makes a request forgeable. The CSRF cookie this module
 * plants, a theme or a locale identifies nobody, and every browser and native
 * client that signs in with a bearer token sends them.
 */
function hasCredentialCookie(req: Request): boolean {
  const header = req.headers.get('cookie')
  if (!header) return false

  const auth = loadedConfig()?.auth
  const configured = [auth?.cookie?.name, auth?.defaultTokenName]

  for (const pair of header.split(';')) {
    const eq = pair.indexOf('=')
    const name = (eq === -1 ? pair : pair.slice(0, eq)).trim().replace(/^__(?:Host|Secure)-/i, '').toLowerCase()
    if (name && (CREDENTIAL_COOKIE_NAMES.includes(name) || configured.some(cookie => typeof cookie === 'string' && cookie.replace(/^__(?:Host|Secure)-/i, '').toLowerCase() === name)))
      return true
  }

  return false
}

/**
 * Check whether an incoming request satisfies the framework's native
 * double-submit CSRF contract (safe method, explicit skip, a Bearer token with
 * no credential cookie beside it, or matching header/body + cookie token).
 */
export function isValidCsrfRequest(request: Request & { _skipCsrf?: boolean, jsonBody?: unknown, formBody?: unknown }): boolean {
  const method = request.method
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS')
    return true

  if (request._skipCsrf === true)
    return true

  const headerToken = request.headers.get(CSRF_HEADER_NAME)
  const bearerOnly = hasValidBearerToken(request) && !hasCredentialCookie(request)
  if (!headerToken && bearerOnly)
    return true

  let submitted = typeof headerToken === 'string' && headerToken ? headerToken : ''

  if (!submitted) {
    const body = (request.jsonBody || request.formBody) as Record<string, unknown> | undefined
    const rawBodyToken = body?._token ?? body?.csrf_token
    if (typeof rawBodyToken === 'string' && rawBodyToken)
      submitted = rawBodyToken
  }

  if (submitted) {
    const cookieToken = csrfCookieToken(request)
    if (cookieToken && safeTokenEqual(submitted, cookieToken))
      return true
  }

  // Bearer precedence holds ONLY when the token is the sole credential. A
  // request that also carries an auth, session or remember-me cookie must
  // satisfy double-submit CSRF, since the token here is not yet verified.
  if (headerToken && bearerOnly)
    return true

  return false
}

/**
 * Generate a fresh CSRF token (hex-encoded, 32 random bytes -> 64 chars).
 */
export function generateCsrfToken(): string {
  crypto.getRandomValues(TOKEN_RANDOM_BYTES)
  return TOKEN_RANDOM_BYTES.toHex()
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower.endsWith('.localhost')
}

const EMPTY_HTTPS_ORIGINS: Array<{ origin: string, host: string, hostname: string }> = []
let cachedEnvAppUrl: string | undefined = ''
let cachedEnvFrontendUrl: string | undefined = ''
let cachedConfigAppUrl = ''
let cachedOriginsList: Array<{ origin: string, host: string, hostname: string }> = EMPTY_HTTPS_ORIGINS

function configuredHttpsOrigins(): Array<{ origin: string, host: string, hostname: string }> {
  const configAppUrl = readConfiguredAppUrl()
  const envAppUrl = process.env.APP_URL
  const envFrontendUrl = process.env.FRONTEND_APP_URL
  if (!envAppUrl && !envFrontendUrl && !configAppUrl)
    return EMPTY_HTTPS_ORIGINS

  if (
    envAppUrl === cachedEnvAppUrl
    && envFrontendUrl === cachedEnvFrontendUrl
    && configAppUrl === cachedConfigAppUrl
  ) {
    return cachedOriginsList
  }

  const origins: Array<{ origin: string, host: string, hostname: string }> = []
  const rawValues = [envAppUrl, envFrontendUrl, configAppUrl]

  for (const raw of rawValues) {
    if (!raw || typeof raw !== 'string')
      continue

    const trimmed = raw.trim()
    if (!trimmed)
      continue

    try {
      const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`)
      if (parsed.protocol !== 'https:' || isLoopbackHost(parsed.hostname))
        continue

      origins.push({
        origin: parsed.origin.toLowerCase(),
        host: parsed.host.toLowerCase(),
        hostname: parsed.hostname.toLowerCase(),
      })
    }
    catch {
      // Ignore malformed env/config values
    }
  }

  cachedEnvAppUrl = envAppUrl
  cachedEnvFrontendUrl = envFrontendUrl
  cachedConfigAppUrl = configAppUrl
  cachedOriginsList = origins.length > 0 ? origins : EMPTY_HTTPS_ORIGINS
  return cachedOriginsList
}

/** The hostname in a `Host`-style value, without its port. IPv6 keeps its brackets. */
function hostnameOf(host: string): string {
  return host.startsWith('[')
    ? host.slice(0, host.indexOf(']') + 1)
    : (host.split(':')[0] ?? '')
}

/** The value the nearest proxy wrote: each hop appends, so the last one. */
function nearestForwarded(req: Request, name: string): string {
  return req.headers.get(name)?.split(',').at(-1)?.trim().toLowerCase() ?? ''
}

/**
 * Determine whether a request came over HTTPS - either directly via TLS or
 * through a TLS-terminating gateway serving a verified configured HTTPS origin
 * (`APP_URL` / `FRONTEND_APP_URL` / `config.app.url`). Preserves plain HTTP on
 * localhost development.
 *
 * `X-Forwarded-Proto` alone is only a claim. It counts once TrustProxies has
 * vouched for it, or for a host the app is configured with: the configured
 * host itself when the gateway replaced `Host` with its upstream's address and
 * kept the public one in `X-Forwarded-Host`, or a subdomain such as `api.`,
 * which is not known to be https until the gateway says so.
 */
export function isSecureCsrfOrigin(req: Request, checkUrl = true): boolean {
  if (checkUrl && req.url.startsWith('https://'))
    return true
  if ((req as unknown as { _forwardedProto?: string })._forwardedProto === 'https')
    return true

  const configured = configuredHttpsOrigins()
  if (configured.length === 0)
    return false

  const rawOrigin = req.headers.get('origin')?.trim().toLowerCase()
  if (rawOrigin && configured.some(entry => entry.origin === rawOrigin))
    return true

  const rawHost = req.headers.get('host')?.trim().toLowerCase() ?? ''
  const hostname = hostnameOf(rawHost)
  if (hostname && !isLoopbackHost(hostname) && configured.some(entry => entry.host === rawHost || entry.hostname === hostname))
    return true

  if (nearestForwarded(req, 'x-forwarded-proto') !== 'https')
    return false

  const publicHostname = hostnameOf(nearestForwarded(req, 'x-forwarded-host')) || hostname
  return configured.some(entry => entry.hostname === publicHostname || publicHostname.endsWith(`.${entry.hostname}`))
}

/**
 * Build a `Set-Cookie` header value for the double-submit CSRF cookie.
 */
export function createCsrfCookie(req: Request, minted?: string): string {
  const token = minted || generateCsrfToken()
  const knownSecureTransport = (req as unknown as Record<symbol, unknown>)[CSRF_SECURE_TRANSPORT]
  // Never read `req.url` when the native server already supplied the transport hint.
  const isSecure = knownSecureTransport === true || isSecureCsrfOrigin(req, knownSecureTransport === undefined)
  const suffix = isSecure ? CSRF_COOKIE_SECURE_SUFFIX : CSRF_COOKIE_SUFFIX
  return `${CSRF_COOKIE_PREFIX}${token}${suffix}`
}

/**
 * Read just the CSRF cookies without building a map of unrelated cookies.
 * Last duplicate wins; the canonical name takes precedence over the legacy
 * name unless its final value is empty. Malformed pairs are skipped.
 */
export function csrfCookieToken(req: Request): string {
  const header = req.headers.get('cookie')
  if (!header) return ''
  if (header.length === CSRF_COOKIE_PREFIX.length + TOKEN_HEX_LENGTH && header.startsWith(CSRF_COOKIE_PREFIX) && !header.includes(';'))
    return header.slice(CSRF_COOKIE_PREFIX.length)

  if (!header.includes(';')) {
    if (header.startsWith(CSRF_COOKIE_PREFIX))
      return header.slice(CSRF_COOKIE_PREFIX.length).trim()
    if (header.startsWith(LEGACY_CSRF_COOKIE_PREFIX))
      return header.slice(LEGACY_CSRF_COOKIE_PREFIX.length).trim()
  }

  let canonical = ''
  let legacy = ''
  let start = 0

  while (start <= header.length) {
    let end = header.indexOf(';', start)
    if (end === -1) end = header.length
    let left = start
    while (left < end && header.charCodeAt(left) <= 32) left++
    let right = end
    while (right > left && header.charCodeAt(right - 1) <= 32) right--

    if (right > left) {
      const eq = header.indexOf('=', left)

      if (eq > left && eq < right) {
        let nameEnd = eq
        while (nameEnd > left && header.charCodeAt(nameEnd - 1) <= 32) nameEnd--
        const name = header.slice(left, nameEnd)

        if (name === CSRF_COOKIE_NAME || name === 'csrf-token') {
          let valStart = eq + 1
          while (valStart < right && header.charCodeAt(valStart) <= 32) valStart++
          const value = header.slice(valStart, right)
          if (name === CSRF_COOKIE_NAME)
            canonical = value
          else
            legacy = value
        }
      }
    }

    start = end + 1
  }

  return canonical || legacy
}

function responseAlreadySeeds(response: Response): boolean {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] }
  const cookies = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [headers.get('set-cookie') || '']

  for (const cookie of cookies) {
    if (
      cookie.startsWith(CSRF_COOKIE_PREFIX)
      || cookie.startsWith(LEGACY_CSRF_COOKIE_PREFIX)
      || cookie.includes(JOINED_CSRF_COOKIE_PREFIX)
      || cookie.includes(JOINED_LEGACY_CSRF_COOKIE_PREFIX)
    ) return true
  }

  return false
}

/**
 * Whether a browser could go on to use a CSRF token from this response.
 */
export function responseMayUseCsrfToken(response: Response): boolean {
  const type = ((response.headers.get('content-type') || '').split(';')[0] ?? '').trim().toLowerCase()
  if (!type)
    return true

  return type === 'text/html'
    || type === 'application/xhtml+xml'
    || type === 'application/json'
    || type.endsWith('+json')
}

/**
 * Whether a response told shared caches they may keep it: its `Cache-Control`
 * says `public` or gives an `s-maxage`, and says neither `private` nor
 * `no-store`.
 */
export function responseDeclaresShared(response: Response): boolean {
  const value = (response.headers.get('cache-control') || '').toLowerCase()
  if (!value || /\b(?:private|no-store)\b/.test(value))
    return false

  return /\bpublic\b/.test(value) || /\bs-maxage\s*=/.test(value)
}

/**
 * Seed the double-submit CSRF cookie on a safe-method response if neither the
 * incoming request nor the outgoing response already carries one (or reuse
 * `minted` when the router already embedded a token into the rendered page).
 */
export function seedCsrfCookieIfMissing(req: Request, response: Response, minted?: string, responseHasNoCookies = false): Response {
  if (!responseMayUseCsrfToken(response))
    return response

  if (responseDeclaresShared(response))
    return response

  if (!minted && csrfCookieToken(req) !== '')
    return response

  if (!responseHasNoCookies && responseAlreadySeeds(response))
    return response

  const cookie = createCsrfCookie(req, minted)

  try {
    response.headers.append('Set-Cookie', cookie)
    return response
  }
  catch {
    const headers = new Headers(response.headers)
    headers.append('Set-Cookie', cookie)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }
}
