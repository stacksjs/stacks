/**
 * Signed-URL helpers for the local storage adapter.
 *
 * Mints and verifies JWT-shaped tokens used by `Storage.disk('local').signedUrl()`.
 * The token format is the standard JWS compact serialization:
 *
 *     base64url(header) . base64url(payload) . base64url(signature)
 *
 * with HMAC-SHA256 (`alg: HS256`) over the app key.
 *
 * Claims:
 *   - `iss` — issuer (default `'stacks'`)
 *   - `iat` — issued-at, epoch seconds
 *   - `exp` — expiry, epoch seconds
 *   - `path` — the storage-relative path the token grants access to
 *
 * The route handler MUST match the token's `path` claim against the
 * actual requested path (rather than trusting the URL alone) so an
 * attacker can't tamper with the path segment to access a different
 * file.
 */

import { Buffer } from 'node:buffer'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import process from 'node:process'
import type { SignedUrlOptions } from './types'

interface SignedTokenClaims {
  iss: string
  iat: number
  exp: number
  path: string
  /**
   * The disk the path is on. Signed with the rest, so it cannot be swapped.
   * A token without one is read from the default disk, as before.
   */
  disk?: string
}

const ALG = 'HS256'
let ephemeralLocalKey: string | undefined

function isLocalRuntime(): boolean {
  const appEnv = (process.env.APP_ENV ?? '').trim().toLowerCase()
  const nodeEnv = (process.env.NODE_ENV ?? '').trim().toLowerCase()
  const name = appEnv || nodeEnv
  if (name === 'production' || name === 'prod' || name === 'staging')
    return false
  if (name === 'test' || name === 'testing')
    return true

  const url = (process.env.APP_URL ?? '').trim()

  if (url) {
    try {
      const host = new URL(url.includes('://') ? url : `https://${url}`).hostname.toLowerCase()
      return host === 'localhost'
        || host.endsWith('.localhost')
        || host === '127.0.0.1'
        || host === '0.0.0.0'
        || host === '::1'
        || host === '[::1]'
    }
    catch {
      // Fall through to name check.
    }
  }

  // Fail closed when neither APP_ENV nor NODE_ENV explicitly declares a local/test
  // runtime (and APP_URL is not loopback) so misconfigured production containers
  // never silently mint ephemeral per-process signing keys.
  return name === 'local' || name === 'dev' || name === 'development' || name === 'test' || name === 'testing'
}

function getAppKey(): string {
  const k = process.env.APP_KEY?.trim()
  if (k && k.length >= 16)
    return k

  // Fail closed in any non-local deployment (production, staging, or public APP_URL),
  // or whenever APP_KEY was explicitly provided but is too short to be safe.
  if (!isLocalRuntime() || (k && k.length < 16)) {
    throw new Error('[storage/signed-url] APP_KEY is missing or too short (need >= 16 chars). Cannot sign URL.')
  }

  // Never fall back to a hardcoded public secret: mint a per-process random
  // key for local development / unit tests when APP_KEY is unset.
  if (!ephemeralLocalKey) {
    ephemeralLocalKey = randomBytes(32).toString('base64')
  }

  return ephemeralLocalKey
}

function getVerificationKeys(): string[] {
  const primary = getAppKey()
  const rawPrev = process.env.APP_PREVIOUS_KEYS
  if (!rawPrev)
    return [primary]

  const prev = rawPrev
    .split(',')
    .map(k => k.trim())
    .filter(k => k.length >= 16 && k !== primary)
  return [primary, ...prev]
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64url')
}

function base64UrlDecode(str: string): Buffer {
  return Buffer.from(str, 'base64url')
}

function normalizeExpiry(expiresIn: number | Date): number {
  const exp = expiresIn instanceof Date
    ? Math.floor(expiresIn.getTime() / 1000)
    : Math.floor(Date.now() / 1000) + Math.floor(expiresIn)
  if (!Number.isFinite(exp))
    throw new RangeError('[storage/signed-url] expiresIn must be a valid Date or finite number of seconds')

  return exp
}

/**
 * Mint a signed token for the given storage path.
 *
 * @example
 * ```ts
 * const token = createSignedStorageToken('reports/q4.pdf', { expiresIn: 3600 })
 * ```
 */
export function createSignedStorageToken(path: string, options: SignedUrlOptions): string {
  const exp = normalizeExpiry(options.expiresIn)
  const iat = Math.floor(Date.now() / 1000)
  const header = { alg: ALG, typ: 'JWT' }
  const payload: SignedTokenClaims = {
    iss: options.issuer || 'stacks',
    iat,
    exp,
    path,
    ...(options.disk ? { disk: options.disk } : {}),
  }
  const headerPart = base64UrlEncode(Buffer.from(JSON.stringify(header)))
  const payloadPart = base64UrlEncode(Buffer.from(JSON.stringify(payload)))
  const signingInput = `${headerPart}.${payloadPart}`
  const sig = base64UrlEncode(createHmac('sha256', getAppKey()).update(signingInput).digest())
  return `${signingInput}.${sig}`
}

/**
 * Result of verifying a signed token.
 */
export interface SignedTokenVerification {
  valid: boolean
  reason?: 'malformed' | 'bad_signature' | 'expired' | 'path_mismatch' | 'disk_mismatch' | 'revoked'
  claims?: SignedTokenClaims
}

/**
 * In-memory set of revoked token signatures (stacksjs/stacks#1873 S-14).
 *
 * Pre-fix there was no way to invalidate a Local-driver signed URL
 * once it had been minted — the only revocation was waiting for the
 * `exp` claim. Apps that mint long-lived signed URLs (download
 * portals, embed tokens) had no recourse when a URL leaked, beyond
 * rotating `APP_KEY` (which kills every URL system-wide).
 *
 * The set is process-local and cleared on restart, which is the
 * right semantic for the Local driver — it's a single-process file-
 * serving primitive. Distributed setups should use S3 / R2 with
 * provider-side revocation. Apps that need cross-process revocation
 * back this with their own cache by listening for the `revoke()`
 * call and replicating.
 *
 * Bounded by entry-count. Only authenticated, expired entries can be
 * discarded; a bare signature has no trustworthy expiry. Capacity exhaustion
 * throws instead of silently making an unexpired revoked URL valid again.
 */
const REVOCATION_LIMIT = 100_000
const DEFAULT_BARE_REVOCATION_TTL_SECONDS = 30 * 24 * 60 * 60
const revokedSignatures = new Map<string, number>()

function rememberRevoked(sigPart: string, expiresAt: number): void {
  if (revokedSignatures.has(sigPart)) return

  if (revokedSignatures.size >= REVOCATION_LIMIT) {
    const now = Math.floor(Date.now() / 1000)

    for (const [signature, expiry] of revokedSignatures) {
      if (expiry <= now) revokedSignatures.delete(signature)
    }
  }

  if (revokedSignatures.size >= REVOCATION_LIMIT)
    throw new Error('[storage/signed-url] Revocation capacity reached. Rotate APP_KEY or use a durable revocation store.')

  revokedSignatures.set(sigPart, expiresAt)
}

export function revokeSignedStorageToken(token: string, options: { allowBareSignature?: boolean } = {}): void {
  if (typeof token !== 'string' || token.length === 0) return

  const parts = token.split('.')
  // Require a full authenticated 3-part token by default so unauthenticated callers
  // cannot exhaust the process-local revocation map with arbitrary 32-byte strings.
  if (parts.length !== 3) {
    if (!options.allowBareSignature) return

    const decodedSig = base64UrlDecode(token)
    if (decodedSig.length !== 32 || base64UrlEncode(decodedSig) !== token) return

    rememberRevoked(token, Math.floor(Date.now() / 1000) + DEFAULT_BARE_REVOCATION_TTL_SECONDS)
    return
  }

  const sig = parts[2]!
  if (!sig) return

  const decodedSig = base64UrlDecode(sig)
  // HS256 signatures are always 32 bytes; ignore malformed/non-signature inputs so they cannot fill capacity.
  if (decodedSig.length !== 32 || base64UrlEncode(decodedSig) !== sig) return

  let expiresAt = Math.floor(Date.now() / 1000) + DEFAULT_BARE_REVOCATION_TTL_SECONDS

  try {
    const payload = JSON.parse(base64UrlDecode(parts[1]!).toString('utf8'))
    if (typeof payload?.path !== 'string') return

    const verified = verifySignedStorageToken(token, payload.path, typeof payload?.disk === 'string' ? payload.disk : undefined)
    if (!verified.valid) return

    if (Number.isFinite(verified.claims?.exp))
      expiresAt = verified.claims!.exp
  }
  catch {
    return
  }

  rememberRevoked(base64UrlEncode(decodedSig), expiresAt)
}

/**
 * Check whether a signature has been revoked. Exposed for tests
 * and for distributed-cache replicators that need to peek at the
 * set; production callers should rely on {@link verifySignedStorageToken}
 * to consult this automatically.
 */
export function isSignedStorageTokenRevoked(sigPart: string): boolean {
  return revokedSignatures.has(base64UrlEncode(base64UrlDecode(sigPart)))
}

/**
 * Test-only: clear the revocation set. The set is process-local
 * and unbounded across tests would let one test's revoke bleed
 * into another's verification.
 */
export function clearRevokedSignedStorageTokens(): void {
  revokedSignatures.clear()
}

/**
 * Verify a signed storage token. The caller MUST pass the requested
 * path so we can ensure the token's `path` claim matches what the
 * client is trying to fetch — otherwise an attacker could substitute
 * any path in the URL and still pass signature verification.
 *
 * @example
 * ```ts
 * const v = verifySignedStorageToken(req.query.token, requestedPath)
 * if (!v.valid) return new Response('Forbidden', { status: 403 })
 * ```
 */
export function verifySignedStorageToken(
  token: string,
  requestedPath: string,
  expectedDisk?: string,
): SignedTokenVerification {
  if (typeof token !== 'string') {
    return { valid: false, reason: 'malformed' }
  }

  const parts = token.split('.')
  if (parts.length !== 3) {
    return { valid: false, reason: 'malformed' }
  }

  const headerPart = parts[0]!
  const payloadPart = parts[1]!
  const sigPart = parts[2]!
  const signingInput = `${headerPart}.${payloadPart}`
  let providedSig: Buffer

  try {
    providedSig = base64UrlDecode(sigPart)
  }
  catch {
    return { valid: false, reason: 'malformed' }
  }
  // One token, one spelling. The last character of a 32-byte signature in
  // base64url carries two unused bits, so up to four strings decode to the same
  // bytes; and the decoder skips characters outside the alphabet. Anything
  // keyed on the token string (a cache, a log, a replay list) would otherwise
  // see one token as several.
  if (base64UrlEncode(providedSig) !== sigPart) {
    return { valid: false, reason: 'bad_signature' }
  }

  let signatureMatched = false

  for (const key of getVerificationKeys()) {
    const expectedSig = createHmac('sha256', key).update(signingInput).digest()

    if (providedSig.length === expectedSig.length && timingSafeEqual(providedSig, expectedSig)) {
      signatureMatched = true
      break
    }
  }

  if (!signatureMatched) {
    return { valid: false, reason: 'bad_signature' }
  }
  // Revocation check runs AFTER signature verify so unauthenticated
  // probing of revoked tokens still hits the bad_signature path
  // (no information leak about what's in the revocation set).
  // See stacksjs/stacks#1873 S-14.
  if (revokedSignatures.has(base64UrlEncode(providedSig))) {
    return { valid: false, reason: 'revoked' }
  }

  let header: { alg?: unknown, typ?: unknown }

  try {
    header = JSON.parse(base64UrlDecode(headerPart).toString('utf8')) as { alg?: unknown, typ?: unknown }
  }
  catch {
    return { valid: false, reason: 'malformed' }
  }

  if (!header || typeof header !== 'object' || header.alg !== ALG || header.typ !== 'JWT') {
    return { valid: false, reason: 'malformed' }
  }

  let claims: SignedTokenClaims

  try {
    claims = JSON.parse(base64UrlDecode(payloadPart).toString('utf8')) as SignedTokenClaims
  }
  catch {
    return { valid: false, reason: 'malformed' }
  }

  const now = Math.floor(Date.now() / 1000)
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || now >= claims.exp) {
    return { valid: false, reason: 'expired' }
  }
  // Path-binding: a token issued for `a.txt` must not be reusable to
  // fetch `b.txt`, even though the signature for the URL is technically
  // valid (the URL contains the path verbatim, so substituting it would
  // fail signature anyway — but defense in depth: verify the claim too,
  // since intermediaries / clients could URL-encode differently).
  if (claims.path !== requestedPath) {
    return { valid: false, reason: 'path_mismatch' }
  }

  if (expectedDisk !== undefined && claims.disk !== undefined && claims.disk !== expectedDisk) {
    return { valid: false, reason: 'disk_mismatch' }
  }

  return { valid: true, claims }
}
