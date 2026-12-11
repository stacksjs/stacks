import process from 'node:process'

const CONFIG_OVERRIDES_KEY = Symbol.for('@stacksjs/config:overrides')
let cachedConfigRuntime: { config?: { app?: { url?: string } } } | undefined
let runtimeAppUrl: string | undefined

/**
 * Supply `app.url` for a programmatic router without pulling `@stacksjs/config`
 * into the startup import graph.
 */
export function setRuntimeCsrfAppUrl(url: unknown): void {
  runtimeAppUrl = typeof url === 'string' ? url : undefined
}

function readConfiguredAppUrl(): string {
  if ((globalThis as Record<symbol, unknown>)[CONFIG_OVERRIDES_KEY] !== undefined) {
    // eslint-disable-next-line ts/no-require-imports
    cachedConfigRuntime ??= require('@stacksjs/config/runtime') as { config?: { app?: { url?: string } } }
    return cachedConfigRuntime.config?.app?.url ?? ''
  }
  return runtimeAppUrl ?? ''
}

export const CSRF_COOKIE_NAME = 'X-CSRF-Token'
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

let cachedOriginsKey = ''
let cachedOriginsList: Array<{ origin: string, host: string, hostname: string }> = []

function configuredHttpsOrigins(): Array<{ origin: string, host: string, hostname: string }> {
  const configAppUrl = readConfiguredAppUrl()
  const envAppUrl = process.env.APP_URL ?? ''
  const envFrontendUrl = process.env.FRONTEND_APP_URL ?? ''
  const cacheKey = `${envAppUrl}\0${envFrontendUrl}\0${configAppUrl}`
  if (cacheKey === cachedOriginsKey)
    return cachedOriginsList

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
  cachedOriginsKey = cacheKey
  cachedOriginsList = origins
  return origins
}

/**
 * Determine whether a request came over HTTPS - either directly via TLS or
 * through a TLS-terminating gateway serving a verified configured HTTPS origin
 * (`APP_URL` / `FRONTEND_APP_URL` / `config.app.url`). Never trusts arbitrary
 * `X-Forwarded-Proto` headers, and preserves plain HTTP on localhost development.
 */
export function isSecureCsrfOrigin(req: Request, checkUrl = true): boolean {
  if (checkUrl && req.url.startsWith('https://'))
    return true

  const configured = configuredHttpsOrigins()
  if (configured.length === 0)
    return false

  const rawOrigin = req.headers.get('origin')?.trim().toLowerCase()
  if (rawOrigin && configured.some(entry => entry.origin === rawOrigin))
    return true

  const rawHost = req.headers.get('host')?.trim().toLowerCase()
  if (rawHost) {
    const hostWithoutPort = rawHost.startsWith('[')
      ? rawHost.slice(0, rawHost.indexOf(']') + 1)
      : (rawHost.split(':')[0] ?? '')
    if (hostWithoutPort && !isLoopbackHost(hostWithoutPort) && configured.some(entry => entry.host === rawHost || entry.hostname === hostWithoutPort))
      return true
  }

  return false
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
