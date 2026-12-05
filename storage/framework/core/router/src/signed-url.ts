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
import type { UrlParamValue, UrlParams } from './stacks-router'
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

/** Strip the `signature` (and optionally `expires`) param from a URL string. */
function stripSignatureParam(input: URL): URL {
  const u = new URL(input.toString())
  u.searchParams.delete(SIGNATURE_PARAM)
  return u
}

/**
 * Payload to HMAC. We sign the entire URL minus the `signature` param
 * itself — the `expires` param IS covered so a caller can't extend the
 * window by tweaking the timestamp without the secret. Query-param order
 * is canonicalised (URLSearchParams sorted) so identical URLs produce
 * identical signatures regardless of how they were composed.
 */
function buildSignaturePayload(input: URL, absolute = true): string {
  const stripped = stripSignatureParam(input)
  stripped.searchParams.sort()
  if (!absolute)
    return `${stripped.pathname}${stripped.search}`
  return stripped.toString()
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
  if (input.startsWith('//'))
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
  params: UrlParams<TName> = {} as UrlParams<TName>,
  options: SignedUrlOptions = {},
): string {
  // `url()` is overloaded so a route with required params demands them; this
  // wrapper takes them as one optional argument and hands them straight over,
  // so the cast is only about reconciling the two call shapes.
  return signUrl((buildUrl as (name: string, params: Record<string, UrlParamValue>) => string)(routeName, params as Record<string, UrlParamValue>), options)
}

/**
 * Laravel-parity alias for generating a time-limited signed route URL.
 *
 * @example
 * ```ts
 * const link = temporarySignedRoute('unsubscribe', 3600, { user: 42 })
 * const relative = temporarySignedRoute('unsubscribe', 3600, { user: 42 }, { absolute: false })
 * ```
 */
export function temporarySignedRoute<TName extends KnownRouteName>(
  routeName: TName,
  ttlSeconds: number,
  params: UrlParams<TName> = {} as UrlParams<TName>,
  options: Omit<SignedUrlOptions, 'ttl'> = {},
): string {
  return signedUrl(routeName, params, { ...options, ttl: ttlSeconds })
}

/** `APP_URL`'s origin, read as `url()` reads it (`https://` when it has no scheme). */
function configuredAppOrigin(): string | null {
  const appUrl = process.env.APP_URL
  if (!appUrl)
    return null
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(appUrl) ? appUrl : `https://${appUrl}`).origin
  }
  catch {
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
  if (expiresRaw !== null) {
    if (!/^\d+$/.test(expiresRaw)) {
      return { valid: false, reason: 'expired' }
    }
    const expires = Number.parseInt(expiresRaw, 10)
    if (!Number.isFinite(expires) || Date.now() / 1000 > expires) {
      return { valid: false, reason: 'expired' }
    }
  }

  try {
    const secret = getSigningSecret()

    // Explicit relative verification (`{ absolute: false }`)
    if (options.absolute === false) {
      if (safeEqualHex(presented, hmacHex(buildSignaturePayload(url, false), secret)))
        return { valid: true }
      return { valid: false, reason: 'invalid-signature' }
    }

    if (safeEqualHex(presented, hmacHex(buildSignaturePayload(url, true), secret)))
      return { valid: true }

    // The same path and query at the app's own origin. A link is signed for
    // the URL the world uses - `APP_URL`, `https://app.example.com` - but
    // behind a proxy that terminates TLS the request reaches Bun as
    // `http://<internal host>/...`, so the signature of every link checked
    // against the request's own URL failed, whatever headers the proxy sent:
    // signed links never worked in production. The origin is the app's
    // configured one, never anything the request supplies.
    const appOrigin = configuredAppOrigin()
    if (appOrigin && appOrigin !== url.origin) {
      const asServed = new URL(`${url.pathname}${url.search}`, appOrigin)
      if (safeEqualHex(presented, hmacHex(buildSignaturePayload(asServed, true), secret)))
        return { valid: true }
    }

    // If caller passed a relative path string without explicitly forcing `absolute: true`,
    // also accept a relative signature.
    if (options.absolute === undefined && isRelativeInput) {
      if (safeEqualHex(presented, hmacHex(buildSignaturePayload(url, false), secret)))
        return { valid: true }
    }

    return { valid: false, reason: 'invalid-signature' }
  }
  catch {
    // Missing secret — treat as invalid rather than crash the request.
    // The throw from getSigningSecret is the boot-time signal; at
    // request time we just refuse.
    return { valid: false, reason: 'invalid-signature' }
  }
}

/**
 * Laravel-style `URL` facade helper exposing `URL.defaults()`, signed routes,
 * and signature verification.
 */
export const UrlHelpers = {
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
