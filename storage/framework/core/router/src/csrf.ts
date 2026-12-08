import process from 'node:process'
import { config } from '@stacksjs/config/runtime'

export const CSRF_COOKIE_NAME = 'X-CSRF-Token'
const CSRF_SECURE_TRANSPORT = Symbol.for('@stacksjs/router:csrf-secure-transport')
const CSRF_COOKIE_PREFIX = `${CSRF_COOKIE_NAME}=`
const LEGACY_CSRF_COOKIE_PREFIX = 'csrf-token='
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
  const configAppUrl = (config as { app?: { url?: string } } | undefined)?.app?.url ?? ''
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
