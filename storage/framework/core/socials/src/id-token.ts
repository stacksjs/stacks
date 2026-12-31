import { Buffer } from 'node:buffer'
import type { SocialsDnsResolver } from './url-guard'
import { assertSafePublicHttpsUrl, fetchSafePublicHttps } from './url-guard'

/**
 * Verify an OIDC `id_token` against its issuer's published signing keys.
 *
 * A JWT is three base64url segments, and decoding the middle one takes no
 * secret: anyone can mint a token that *says* `sub: "001234.someoneElse"` and
 * `email_verified: true`. The signature is the only thing separating a claim
 * the issuer made from a claim an attacker typed, so reading claims without
 * checking it is not a weaker check, it is no check at all
 * (stacksjs/stacks#2907).
 *
 * Supported asymmetric algorithms: RS256, RS384, RS512, and ES256 via Web Crypto.
 * Symmetric algorithms (HS*) and `alg: none` are unconditionally refused, and
 * the JWK's `kty` (and `alg`, when present) must match the JWT header algorithm.
 */

export type SupportedIdTokenAlgorithm = 'RS256' | 'RS384' | 'RS512' | 'ES256'

const SUPPORTED_ALGORITHMS: ReadonlyArray<SupportedIdTokenAlgorithm> = ['RS256', 'RS384', 'RS512', 'ES256']

interface AlgorithmSpec {
  kty: 'RSA' | 'EC'
  crv?: 'P-256'
  importAlgorithm: RsaHashedImportParams | EcKeyImportParams
  verifyAlgorithm: AlgorithmIdentifier | EcdsaParams
}

const ALGORITHM_SPECS: Record<SupportedIdTokenAlgorithm, AlgorithmSpec> = {
  RS256: {
    kty: 'RSA',
    importAlgorithm: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    verifyAlgorithm: { name: 'RSASSA-PKCS1-v1_5' },
  },
  RS384: {
    kty: 'RSA',
    importAlgorithm: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-384' },
    verifyAlgorithm: { name: 'RSASSA-PKCS1-v1_5' },
  },
  RS512: {
    kty: 'RSA',
    importAlgorithm: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-512' },
    verifyAlgorithm: { name: 'RSASSA-PKCS1-v1_5' },
  },
  ES256: {
    kty: 'EC',
    crv: 'P-256',
    importAlgorithm: { name: 'ECDSA', namedCurve: 'P-256' },
    verifyAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
  },
}

/** The RSA or EC fields of a JWK, as a JWKS endpoint publishes them. */
interface SigningKey {
  kty: string
  kid?: string
  alg?: string
  use?: string
  n?: string
  e?: string
  crv?: string
  x?: string
  y?: string
}

export interface VerifyIdTokenOptions {
  /** The issuer's JWKS endpoint, e.g. `https://appleid.apple.com/auth/keys`. */
  jwksUrl: string
  /**
   * The `iss` the token must carry. An array accepts any one of them, which
   * Google needs: it issues both `accounts.google.com` and
   * `https://accounts.google.com` and treats them as the same issuer.
   */
  issuer: string | readonly string[]
  /** The client id(s) the token must be addressed to. */
  audience: string | readonly string[]
  /** When supplied, the token's `nonce` must match it exactly. */
  nonce?: string
  /** Allowed signing algorithms. Defaults to `['RS256', 'RS384', 'RS512', 'ES256']`. */
  algorithms?: ReadonlyArray<SupportedIdTokenAlgorithm>
  /** Tolerance for clock drift between this server and the issuer. Default 60s. */
  clockSkewSeconds?: number
  /** Milliseconds since the epoch; injectable so tests need no real clock. */
  now?: number
  /** Optional DNS resolver override for deterministic SSRF/rebinding tests. */
  resolve?: SocialsDnsResolver
}

export interface IdTokenClaims {
  iss: string
  aud: string | string[]
  azp?: string
  exp: number
  sub: string
  iat?: number
  nbf?: number
  nonce?: string
  [key: string]: unknown
}

/** Cached JWKS responses, keyed by endpoint (bounded LRU). */
const MAX_KEY_CACHE_ENTRIES = 64
const MAX_JWKS_BODY_BYTES = 256 * 1024
const MAX_JWKS_KEYS = 128
const keyCache = new Map<string, { keys: SigningKey[], fetchedAt: number }>()

/** How long a fetched key set is reused before it is fetched again. */
const CACHE_TTL_MS = 10 * 60 * 1000

/**
 * The floor between two fetches of the same endpoint.
 *
 * An unknown `kid` triggers a refetch, because that is what key rotation looks
 * like. It is also what a token carrying a random `kid` looks like, and
 * without a floor an attacker could turn one unauthenticated request into one
 * request to Apple, which is a denial-of-service lever pointed at both of us.
 */
const REFETCH_FLOOR_MS = 60 * 1000

/** Drop every cached key set. Exported for tests and key-rotation drills. */
export function clearSigningKeyCache(): void {
  keyCache.clear()
}

function setCachedKeys(jwksUrl: string, keys: SigningKey[], fetchedAt: number): void {
  keyCache.delete(jwksUrl)

  if (keyCache.size >= MAX_KEY_CACHE_ENTRIES) {
    for (const [key, entry] of keyCache) {
      if (fetchedAt - entry.fetchedAt >= CACHE_TTL_MS)
        keyCache.delete(key)
    }

    while (keyCache.size >= MAX_KEY_CACHE_ENTRIES) {
      const oldest = keyCache.keys().next().value
      if (oldest === undefined)
        break

      keyCache.delete(oldest)
    }
  }

  keyCache.set(jwksUrl, { keys, fetchedAt })
}

async function fetchSigningKeys(jwksUrl: string, now: number, resolve?: SocialsDnsResolver): Promise<SigningKey[]> {
  const { response, text } = await fetchSafePublicHttps(jwksUrl, {}, {
    label: 'JWKS URL',
    timeoutMs: 15_000,
    maxBytes: MAX_JWKS_BODY_BYTES,
    resolve,
  })
  if (!response.ok)
    throw new Error(`id_token verification failed: could not fetch signing keys from ${jwksUrl} (HTTP ${response.status})`)

  let body: { keys?: SigningKey[] }

  try {
    body = JSON.parse(text) as { keys?: SigningKey[] }
  }
  catch {
    throw new Error(`id_token verification failed: invalid JWKS JSON from ${jwksUrl}`)
  }

  const keys = Array.isArray(body?.keys) ? body.keys.slice(0, MAX_JWKS_KEYS) : []
  setCachedKeys(jwksUrl, keys, now)
  return keys
}

/**
 * The key named by `kid`, fetching the key set when it is absent or stale.
 *
 * A miss against a cached set is retried once against a fresh one, so a key
 * rotation does not reject valid tokens until the TTL happens to expire.
 */
async function resolveSigningKey(
  jwksUrl: string,
  kid: string,
  expectedAlg: SupportedIdTokenAlgorithm,
  now: number,
  resolve?: SocialsDnsResolver,
): Promise<SigningKey> {
  const cached = keyCache.get(jwksUrl)
  const fresh = cached !== undefined && now - cached.fetchedAt < CACHE_TTL_MS

  if (fresh) {
    // Refresh LRU recency on hit
    keyCache.delete(jwksUrl)
    keyCache.set(jwksUrl, cached)
  }

  let keys = fresh ? cached.keys : await fetchSigningKeys(jwksUrl, now, resolve)
  let key = keys.find(candidate => candidate.kid === kid)

  if (!key && fresh && now - cached.fetchedAt >= REFETCH_FLOOR_MS) {
    keys = await fetchSigningKeys(jwksUrl, now, resolve)
    key = keys.find(candidate => candidate.kid === kid)
  }

  if (!key)
    throw new Error(`id_token verification failed: no signing key matches kid "${kid}"`)

  const spec = ALGORITHM_SPECS[expectedAlg]
  if (key.kty !== spec.kty)
    throw new Error(`id_token verification failed: signing key "${kid}" is ${key.kty}, expected ${spec.kty}`)

  if (key.alg !== undefined && key.alg !== expectedAlg)
    throw new Error(`id_token verification failed: signing key "${kid}" is pinned to ${key.alg}, not ${expectedAlg}`)

  return key
}

function decodeSegment(segment: string, what: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('not an object')

    return parsed as Record<string, unknown>
  }
  catch {
    throw new Error(`id_token verification failed: ${what} is not valid JSON`)
  }
}

async function importVerificationKey(key: SigningKey, alg: SupportedIdTokenAlgorithm): Promise<CryptoKey> {
  const spec = ALGORITHM_SPECS[alg]

  if (spec.kty === 'RSA') {
    if (typeof key.n !== 'string' || typeof key.e !== 'string')
      throw new Error(`id_token verification failed: RSA signing key is missing n/e parameters`)

    return await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: key.n, e: key.e, alg, ext: true },
      spec.importAlgorithm,
      false,
      ['verify'],
    )
  }

  if (key.crv !== spec.crv || typeof key.x !== 'string' || typeof key.y !== 'string')
    throw new Error(`id_token verification failed: EC signing key must use curve ${spec.crv} with x/y parameters`)

  return await crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: key.crv, x: key.x, y: key.y, ext: true },
    spec.importAlgorithm,
    false,
    ['verify'],
  )
}

/**
 * Verify `token` and return its claims.
 *
 * Throws on anything short of a complete pass: a bad signature, an unknown
 * key, the wrong issuer or audience, an expired or not-yet-valid token, or a
 * nonce that does not match the one expected. The returned claims have been
 * verified; nothing else in this module hands back unverified ones.
 */
export async function verifyIdToken(token: string, options: VerifyIdTokenOptions): Promise<IdTokenClaims> {
  assertSafePublicHttpsUrl(options.jwksUrl, 'JWKS URL')

  const parts = token.split('.')
  if (parts.length !== 3)
    throw new Error('id_token verification failed: malformed token')

  const [rawHeader, rawPayload, rawSignature] = parts as [string, string, string]
  const header = decodeSegment(rawHeader, 'header')

  const allowed = options.algorithms ?? SUPPORTED_ALGORITHMS
  const alg = header.alg
  if (typeof alg !== 'string' || !SUPPORTED_ALGORITHMS.includes(alg as SupportedIdTokenAlgorithm) || !allowed.includes(alg as SupportedIdTokenAlgorithm))
    throw new Error(`id_token verification failed: unsupported algorithm ${JSON.stringify(alg)}, expected ${allowed.join(', ')}`)

  const verifiedAlg = alg as SupportedIdTokenAlgorithm

  if (typeof header.kid !== 'string' || header.kid === '')
    throw new Error('id_token verification failed: header has no kid')

  const now = options.now ?? Date.now()
  const key = await resolveSigningKey(options.jwksUrl, header.kid, verifiedAlg, now, options.resolve)
  const cryptoKey = await importVerificationKey(key, verifiedAlg)

  const signed = await crypto.subtle.verify(
    ALGORITHM_SPECS[verifiedAlg].verifyAlgorithm,
    cryptoKey,
    Buffer.from(rawSignature, 'base64url'),
    Buffer.from(`${rawHeader}.${rawPayload}`),
  )

  if (!signed)
    throw new Error('id_token verification failed: signature does not match the issuer\'s key')

  // Only now are the claims worth reading.
  const claims = decodeSegment(rawPayload, 'payload') as IdTokenClaims
  const skewMs = (options.clockSkewSeconds ?? 60) * 1000

  const issuers = Array.isArray(options.issuer) ? options.issuer : [options.issuer]
  if (!issuers.includes(claims.iss))
    throw new Error(`id_token verification failed: issuer is ${JSON.stringify(claims.iss)}, expected ${issuers.map(one => JSON.stringify(one)).join(' or ')}`)

  const accepted = Array.isArray(options.audience) ? options.audience : [options.audience]
  const presented = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (!presented.some(one => accepted.includes(one)))
    throw new Error('id_token verification failed: token is addressed to a different client')

  // OIDC Core §3.1.3.7 rules 4 & 5: multi-audience tokens MUST carry a matching
  // `azp` (authorized party), and whenever `azp` is present it MUST match our client.
  if (Array.isArray(claims.aud) && claims.aud.length > 1) {
    if (typeof claims.azp !== 'string' || !accepted.includes(claims.azp))
      throw new Error('id_token verification failed: multi-audience token requires an azp claim matching this client')
  }
  else if (claims.azp !== undefined) {
    if (typeof claims.azp !== 'string' || !accepted.includes(claims.azp))
      throw new Error('id_token verification failed: authorized party (azp) does not match this client')
  }

  if (typeof claims.exp !== 'number' || claims.exp * 1000 + skewMs <= now)
    throw new Error('id_token verification failed: token has expired')

  if (typeof claims.iat === 'number' && claims.iat * 1000 - skewMs > now)
    throw new Error('id_token verification failed: token was issued in the future')

  if (typeof claims.nbf === 'number' && claims.nbf * 1000 - skewMs > now)
    throw new Error('id_token verification failed: token is not valid yet')

  if (options.nonce !== undefined && claims.nonce !== options.nonce)
    throw new Error('id_token verification failed: nonce does not match')

  if (typeof claims.sub !== 'string' || claims.sub === '')
    throw new Error('id_token verification failed: token has no subject')

  return claims
}
