/**
 * HMAC-signed URLs for temporary-access links.
 *
 * Implements Laravel's `URL::signedRoute(...)` + `URL::hasValidSignature()`
 * shape: produce a URL with an `expires` timestamp and a `signature` query
 * parameter that HMAC-covers the rest of the URL, then verify both at
 * request time before letting the action run.
 *
 * Use cases: email-verification links, password reset, unsubscribe,
 * one-time download URLs, magic-login. Anything where you'd rather not
 * hand out a long-lived bearer token but still need a single URL that
 * proves it came from you.
 *
 * See stacksjs/stacks#1870 R-7.
 */

import type { EnhancedRequest, KnownRouteName } from '@stacksjs/bun-router'
import type { RequiresUrlParams, UrlParamValue, UrlParams } from './stacks-router'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { clearUrlDefaults, getUrlDefaults, setUrlDefaults, url as buildUrl } from './stacks-router'

const SIGNATURE_PARAM = 'signature'
const EXPIRES_PARAM = 'expires'

/**
 * Resolve the secret to sign with. Prefers `APP_KEY` (matches the rest of
 * Stacks' crypto layer) and falls back to `STACKS_SIGNED_URL_SECRET`. If
 * neither is set, throws — silently signing with an empty key would mean
 * every link is forge-able by anyone who reads the source.
 *
 * Kept as a function (not a module-level const) so test setups that
 * mutate `process.env` mid-run pick up the new value.
 */
function getSigningSecret(): string {
  const secret = process.env.APP_KEY || process.env.STACKS_SIGNED_URL_SECRET
  if (!secret || secret.length < 16) {
    throw new Error(
      '[router] signed URLs require APP_KEY (≥ 16 chars) or STACKS_SIGNED_URL_SECRET. '
      + 'Run `./buddy key:generate` or set the env var.',
    )
  }

  return secret
}

function getVerificationSecrets(): string[] {
  const primary = getSigningSecret()
  const rawPrev = process.env.APP_PREVIOUS_KEYS
  if (!rawPrev)
    return [primary]

  const prev = rawPrev
    .split(',')
    .map(k => k.trim())
    .filter(k => k.length >= 16 && k !== primary)
  return [primary, ...prev]
}

function isInternalProxyHost(hostname: string): boolean {
  const h = hostname.toLowerCase()
  if (h === 'localhost' || h === '0.0.0.0' || h === '::1' || h === '[::1]' || h.endsWith('.internal') || h.endsWith('.local'))
    return true
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h))
    return true
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h))
    return true
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h))
    return true

  const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h)

  if (m172) {
    const oct = Number(m172[1])
    if (oct >= 16 && oct <= 31)
      return true
  }

  return false
}

function hmacHex(payload: string, secret: string): string {
  return new Bun.CryptoHasher('sha256', secret).update(payload).digest('hex')
}

/**
 * `node:crypto.timingSafeEqual`, resolved on first verification instead of at
 * import.
 *
 * This module is re-exported from the router barrel, so a static
 * `import ... from 'node:crypto'` here made every `import { route } from
 * '@stacksjs/router'` initialise the optional native crypto subsystem -
 * including in the overwhelming majority of applications that never verify a
 * signed URL. Signing itself never needed it: that path is `Bun.CryptoHasher`.
 *
 * `process.getBuiltinModule` is the synchronous way to reach a builtin without
 * putting it in the import graph, which matters twice over: `verifySignedUrl`
 * is a synchronous API and cannot await a dynamic import, and a static import
 * would be hoisted back to load time no matter where it sat in the file.
 *
 * The resolved function is cached, so the cost is paid once per process by
 * whoever verifies first rather than by everyone who imports the router.
 *
 * See stacksjs/stacks#2450.
 */
let nativeTimingSafeEqual: ((a: Buffer, b: Buffer) => boolean) | undefined

function timingSafeEqual(a: Buffer, b: Buffer): boolean {
  nativeTimingSafeEqual ??= (process.getBuiltinModule('node:crypto') as typeof import('node:crypto')).timingSafeEqual
  return nativeTimingSafeEqual(a, b)
}

/**
 * Hash equality that doesn't leak length / position via early-return.
 * Wrapped here because Bun's hex strings can vary by case across
 * runtimes — normalise to lower then compare byte-wise.
 */
function safeEqualHex(a: string, b: string): boolean {
  // Reject non-hex characters explicitly: Buffer.from(str, 'hex') stops at the
  // first invalid char and would otherwise accept trailing garbage.
  if (a.length === 0 || a.length !== b.length || a.length % 2 !== 0)
    return false
  if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b))
    return false

  const ba = Buffer.from(a.toLowerCase(), 'hex')
  const bb = Buffer.from(b.toLowerCase(), 'hex')
  if (ba.length !== bb.length) return false

  return timingSafeEqual(ba, bb)
}

function buildCanonicalRelativePayload(input: URL): string {
  const entries: Array<[string, string]> = []
  input.searchParams.forEach((value, key) => {
    if (key !== SIGNATURE_PARAM)
      entries.push([key, value])
  })
  if (entries.length === 0)
    return input.pathname

  const params = new URLSearchParams(entries)
  params.sort()
  const qs = params.toString()
  return qs ? `${input.pathname}?${qs}` : input.pathname
}

function buildSignaturePayload(input: URL, absolute = true): string {
  const relativePayload = buildCanonicalRelativePayload(input)
  if (!absolute)
    return relativePayload

  return `${input.origin}${relativePayload}${input.hash}`
}

export interface SignedUrlOptions {
  /**
   * Absolute expiry (Unix seconds). Mutually exclusive with `ttl`. When
   * both are omitted, the URL never expires — fine for short-lived
   * single-use tokens that you tombstone elsewhere; risky for anything
   * else.
   */
  expiresAt?: number
  /** Seconds-from-now expiry. Wins over `expiresAt` when both are passed. */
  ttl?: number
  /**
   * Whether to sign and return an absolute URL including scheme + host (default: `true`).
   * Set `absolute: false` to produce a relative signed path like `/unsubscribe/42?expires=...&signature=...`.
   */
  absolute?: boolean
}

export interface VerifySignedUrlOptions {
  /**
   * Set `false` to verify a relative signature (path + query only, ignoring origin/host).
   * When omitted, absolute signatures are checked first, and relative string inputs also fall back to relative verification.
   */
  absolute?: boolean
}

/**
 * Sign an existing URL (full or path-only). Returns a new URL string
 * with `expires` (optional) and `signature` query params appended.
 *
 * Path-only inputs (`/api/email/verify?user=42`) inherit `APP_URL` as
 * the origin — same convention as {@link buildUrl}.
 */
export function signUrl(input: string, options: SignedUrlOptions = {}): string {
  const secret = getSigningSecret()
  if (/^\/[/\\]/.test(input))
    throw new Error('[router] signUrl: protocol-relative URLs are not allowed.')

  const url = /^https?:\/\//i.test(input)
    ? new URL(input)
    : new URL(input.startsWith('/') ? input : `/${input}`, configuredAppOrigin() ?? 'https://localhost')

  if (options.ttl !== undefined && options.expiresAt !== undefined) {
    // ttl wins — documented above, but warn-once so the caller can fix
    // the duplication rather than wonder why one of the two was ignored.
    warnOnce('dual-expiry', '[router] signUrl: both `ttl` and `expiresAt` provided - using `ttl`.')
  }

  if (options.ttl !== undefined) {
    if (!Number.isFinite(options.ttl))
      throw new Error('[router] signUrl: `ttl` must be a finite number.')

    url.searchParams.set(EXPIRES_PARAM, String(Math.floor(Date.now() / 1000) + Math.floor(options.ttl)))
  }
  else if (options.expiresAt !== undefined) {
    if (!Number.isFinite(options.expiresAt))
      throw new Error('[router] signUrl: `expiresAt` must be a finite number.')

    url.searchParams.set(EXPIRES_PARAM, String(Math.floor(options.expiresAt)))
  }

  const absolute = options.absolute !== false
  const payload = buildSignaturePayload(url, absolute)
  url.searchParams.set(SIGNATURE_PARAM, hmacHex(payload, secret))
  return absolute ? url.toString() : `${url.pathname}${url.search}`
}

/** One-time warning gate. Keyed so future warnings here can share it. */
let _warnedKeys: Set<string> | undefined

function warnOnce(key: string, message: string): void {
  if (_warnedKeys?.has(key)) return

  const warnedKeys = _warnedKeys ??= new Set()
  warnedKeys.add(key)
  console.warn(message)
}

/**
 * Convenience wrapper that resolves a named route to a URL via {@link buildUrl}
 * and then signs it. Mirrors Laravel's `URL::signedRoute()`.
 *
 * @example
 * ```ts
 * route.get('/api/email/verify', VerifyEmailAction).name('email.verify')
 * const link = signedUrl('email.verify', { user: 42 }, { ttl: 60 * 60 * 24 })
 * // → https://app.example.com/api/email/verify?user=42&expires=1716470400&signature=…
 * ```
 */
export function signedUrl<TName extends KnownRouteName>(
  routeName: TName,
  ...rest: RequiresUrlParams<TName> extends true
    ? [params: UrlParams<TName>, options?: SignedUrlOptions]
    : [params?: UrlParams<TName>, options?: SignedUrlOptions]
): string
export function signedUrl(
  routeName: string,
  params: Record<string, UrlParamValue> = {},
  options: SignedUrlOptions = {},
): string {
  return signUrl((buildUrl as (name: string, params: Record<string, UrlParamValue>) => string)(routeName, params), options)
}

export function temporarySignedRoute<TName extends KnownRouteName>(
  routeName: TName,
  ttlSeconds: number,
  ...rest: RequiresUrlParams<TName> extends true
    ? [params: UrlParams<TName>, options?: Omit<SignedUrlOptions, 'ttl'>]
    : [params?: UrlParams<TName>, options?: Omit<SignedUrlOptions, 'ttl'>]
): string
export function temporarySignedRoute(
  routeName: string,
  ttlSeconds: number,
  params: Record<string, UrlParamValue> = {},
  options: Omit<SignedUrlOptions, 'ttl'> = {},
): string {
  return (signedUrl as (name: string, p: Record<string, UrlParamValue>, o: SignedUrlOptions) => string)(routeName, params, { ...options, ttl: ttlSeconds })
}

let cachedAppOriginInput: string | undefined
let cachedAppOriginValue: string | null = null
let cachedAppOriginInit = false

/** `APP_URL`'s origin, read as `url()` reads it (`https://` when it has no scheme). */
function configuredAppOrigin(): string | null {
  const appUrl = process.env.APP_URL
  if (cachedAppOriginInit && appUrl === cachedAppOriginInput)
    return cachedAppOriginValue

  cachedAppOriginInput = appUrl
  cachedAppOriginInit = true

  if (!appUrl) {
    cachedAppOriginValue = null
    return null
  }

  try {
    cachedAppOriginValue = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(appUrl) ? appUrl : `https://${appUrl}`).origin
    return cachedAppOriginValue
  }
  catch {
    cachedAppOriginValue = null
    return null
  }
}

/**
 * Result of {@link verifySignedUrl}. The `reason` only fires when `valid`
 * is `false` — gives callers (and middleware) enough to decide whether
 * to log, return 401, or return 410 (expired vs. tampered).
 */
export type SignedUrlVerifyResult =
  | { valid: true }
  | { valid: false, reason: 'missing-signature' | 'expired' | 'invalid-signature' }

/**
 * Verify the `signature` (and optional `expires`) on an incoming URL.
 * Returns a discriminated result so callers can pick their own status
 * code per failure mode.
 */
export function verifySignedUrl(input: string | URL, options: VerifySignedUrlOptions = {}): SignedUrlVerifyResult {
  if (typeof input === 'string' && /^\/[/\\]/.test(input))
    return { valid: false, reason: 'invalid-signature' }

  const isRelativeInput = typeof input === 'string' && !/^https?:\/\//i.test(input)
  let url: URL

  try {
    url = typeof input === 'string' ? new URL(input, configuredAppOrigin() ?? 'https://localhost') : input
  }
  catch {
    return { valid: false, reason: 'invalid-signature' }
  }

  const signatures = url.searchParams.getAll(SIGNATURE_PARAM)
  if (signatures.length === 0 || !signatures[0]) return { valid: false, reason: 'missing-signature' }
  if (signatures.length > 1) return { valid: false, reason: 'invalid-signature' }

  const presented = signatures[0]

  const expiresValues = url.searchParams.getAll(EXPIRES_PARAM)
  if (expiresValues.length > 1) return { valid: false, reason: 'invalid-signature' }

  const expiresRaw = expiresValues[0] ?? null

  // Verify HMAC BEFORE checking expiry so attackers cannot probe expiry state
  // on forged URLs without holding a valid signature.
  let signatureValid = false

  try {
    const secrets = getVerificationSecrets()
    const relativePayload = buildCanonicalRelativePayload(url)
    const hash = url.hash
    const appOrigin = configuredAppOrigin()
    const appHostname = appOrigin ? new URL(appOrigin).hostname.toLowerCase() : null
    const canUseAppOriginProxyFallback = Boolean(
      appOrigin
      && appOrigin !== url.origin
      && (url.hostname.toLowerCase() === appHostname || isInternalProxyHost(url.hostname)),
    )

    for (const secret of secrets) {
      if (options.absolute === false) {
        if (safeEqualHex(presented, hmacHex(relativePayload, secret))) {
          signatureValid = true
          break
        }
      }
      else {
        if (safeEqualHex(presented, hmacHex(`${url.origin}${relativePayload}${hash}`, secret))) {
          signatureValid = true
          break
        }

        if (canUseAppOriginProxyFallback && safeEqualHex(presented, hmacHex(`${appOrigin}${relativePayload}${hash}`, secret))) {
          signatureValid = true
          break
        }

        if (options.absolute === undefined && isRelativeInput && safeEqualHex(presented, hmacHex(relativePayload, secret))) {
          signatureValid = true
          break
        }
      }
    }
  }
  catch {
    // Missing secret — treat as invalid rather than crash the request.
    return { valid: false, reason: 'invalid-signature' }
  }

  if (!signatureValid)
    return { valid: false, reason: 'invalid-signature' }

  if (expiresRaw !== null) {
    if (!/^\d+$/.test(expiresRaw)) {
      return { valid: false, reason: 'expired' }
    }

    const expires = Number.parseInt(expiresRaw, 10)
    if (!Number.isFinite(expires) || Date.now() / 1000 > expires) {
      return { valid: false, reason: 'expired' }
    }
  }

  return { valid: true }
}

/**
 * Laravel-style `URL` facade helper exposing `URL.defaults()`, signed routes,
 * and signature verification.
 */
export const UrlHelpers: {
  defaults: (defaults: Record<string, UrlParamValue>) => void
  getDefaults: () => Record<string, UrlParamValue>
  clearDefaults: () => void
  route: typeof buildUrl
  sign: typeof signUrl
  signedRoute: typeof signedUrl
  temporarySignedRoute: typeof temporarySignedRoute
  verifySignedUrl: typeof verifySignedUrl
  hasValidSignature: (input: Request | string | URL, options?: VerifySignedUrlOptions) => boolean
} = {
  defaults(defaults: Record<string, UrlParamValue>): void {
    setUrlDefaults(defaults)
  },
  getDefaults(): Record<string, UrlParamValue> {
    return getUrlDefaults()
  },
  clearDefaults(): void {
    clearUrlDefaults()
  },
  route: buildUrl,
  sign: signUrl,
  signedRoute: signedUrl,
  temporarySignedRoute,
  verifySignedUrl,
  hasValidSignature(input: Request | string | URL, options?: VerifySignedUrlOptions): boolean {
    const target = input instanceof Request ? input.url : input
    return verifySignedUrl(target, options).valid
  },
}

export { UrlHelpers as URL }

;(globalThis as Record<symbol, unknown>)[Symbol.for('stacks.router.verifySignedUrl')] = verifySignedUrl

/**
 * Middleware shape for `route.middleware('signed')`. Verifies the
 * incoming URL's signature and throws a `Response` (the router's
 * short-circuit contract) when it fails. Drop in as a route-level
 * middleware on any URL minted by {@link signedUrl}.
 *
 * @example
 * ```ts
 * route.get('/email/verify', 'Actions/VerifyEmail').middleware('signed')
 * ```
 */
export async function verifySignedUrlMiddleware(req: EnhancedRequest): Promise<void> {
  const result = verifySignedUrl(req.url)
  if (result.valid) return
  // 410 Gone for expired (the link existed but is no longer valid);
  // 401 Unauthorized for missing/tampered (the caller doesn't have
  // a usable credential). Both shapes are documented in RFC 7231 §6.
  const status = result.reason === 'expired' ? 410 : 401
  throw Response.json({ error: result.reason }, { status })
}
