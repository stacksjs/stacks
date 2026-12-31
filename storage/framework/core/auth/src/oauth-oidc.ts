import type { OAuthAuthorizationServerMetadata } from './oauth-metadata'
import type { ResolvedOAuthProviderConfig } from './oauth-provider'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { oauthAuthorizationServerMetadata } from './oauth-metadata'

export type OidcSigningAlgorithm = 'RS256' | 'ES256'

export interface OidcPublicJwk {
  kty: 'RSA' | 'EC'
  use: 'sig'
  alg: OidcSigningAlgorithm
  kid: string
  // RSA public components
  n?: string
  e?: string
  // EC public components
  crv?: string
  x?: string
  y?: string
}

export interface OidcJwksDocument {
  keys: OidcPublicJwk[]
}

export interface OidcSigningKey {
  kid: string
  alg: OidcSigningAlgorithm
  privateKey: CryptoKey
  publicKey: CryptoKey
  publicJwk: OidcPublicJwk
}

export interface OpenIdConfigurationMetadata extends OAuthAuthorizationServerMetadata {
  jwks_uri: string
  id_token_signing_alg_values_supported: OidcSigningAlgorithm[]
  subject_types_supported: Array<'public' | 'pairwise'>
  claims_supported: string[]
  userinfo_endpoint: string
}

export interface OpenIdConfigurationOptions {
  jwksUri?: string
  userinfoEndpoint?: string
  idTokenSigningAlgs?: OidcSigningAlgorithm[]
  subjectTypes?: Array<'public' | 'pairwise'>
  claimsSupported?: string[]
}

export interface IssueIdTokenInput {
  sub: string | number
  aud: string | string[]
  iss: string
  azp?: string
  nonce?: string
  authTime?: number
  email?: string
  emailVerified?: boolean
  name?: string
  picture?: string
  atHash?: string
  expiresInSeconds?: number
  issuedAt?: number
  claims?: Record<string, unknown>
}

export interface IdTokenHeader {
  alg: OidcSigningAlgorithm
  typ: 'JWT'
  kid: string
}

export interface IdTokenPayload {
  iss: string
  sub: string
  aud: string | string[]
  azp?: string
  exp: number
  iat: number
  nonce?: string
  auth_time?: number
  email?: string
  email_verified?: boolean
  name?: string
  picture?: string
  at_hash?: string
  [claim: string]: unknown
}

export interface VerifyIdTokenOptions {
  issuer?: string
  audience?: string
  nonce?: string
  /** Signing keys or public JWKs used to verify the JWT signature. Defaults to the default OIDC signing key. */
  keys?: Array<OidcSigningKey | OidcPublicJwk>
  /** Allowed clock skew in seconds (default 0). */
  clockToleranceSeconds?: number
  /** Current unix time in seconds (defaults to `Math.floor(Date.now() / 1000)`). */
  nowSeconds?: number
}

export interface VerifiedIdToken {
  header: IdTokenHeader
  payload: IdTokenPayload
}

export class OidcTokenVerificationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OidcTokenVerificationError'
  }
}

const DEFAULT_CLAIMS_SUPPORTED = [
  'sub',
  'iss',
  'aud',
  'exp',
  'iat',
  'auth_time',
  'nonce',
  'email',
  'email_verified',
  'name',
  'picture',
]

function base64UrlEncode(data: Uint8Array | Buffer | string): string {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)
  return buf.toString('base64url')
}

function base64UrlDecode(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new OidcTokenVerificationError('Invalid base64url segment in JWT.')
  }

  return Buffer.from(value, 'base64url')
}

/**
 * Compute RFC 7638 JWK thumbprint for a deterministic, stable `kid`.
 */
function computeJwkThumbprint(jwk: JsonWebKey): string {
  let canonical: string

  if (jwk.kty === 'RSA' && jwk.e && jwk.n) {
    canonical = JSON.stringify({ e: jwk.e, kty: 'RSA', n: jwk.n })
  }
  else if (jwk.kty === 'EC' && jwk.crv && jwk.x && jwk.y) {
    canonical = JSON.stringify({ crv: jwk.crv, kty: 'EC', x: jwk.x, y: jwk.y })
  }
  else {
    throw new TypeError(`Unsupported JWK key type for OIDC thumbprint: ${String(jwk.kty)}`)
  }

  return createHash('sha256').update(canonical).digest('base64url')
}

function extractPublicJwk(jwk: JsonWebKey, alg: OidcSigningAlgorithm, kid: string): OidcPublicJwk {
  if (jwk.kty === 'RSA') {
    if (!jwk.n || !jwk.e) {
      throw new TypeError('RSA JWK must contain public parameters n and e.')
    }

    return {
      kty: 'RSA',
      use: 'sig',
      alg,
      kid,
      n: jwk.n,
      e: jwk.e,
    }
  }

  if (jwk.kty === 'EC') {
    if (!jwk.crv || !jwk.x || !jwk.y) {
      throw new TypeError('EC JWK must contain public parameters crv, x, and y.')
    }

    return {
      kty: 'EC',
      use: 'sig',
      alg,
      kid,
      crv: jwk.crv,
      x: jwk.x,
      y: jwk.y,
    }
  }

  throw new TypeError(`Unsupported JWK key type: ${String(jwk.kty)}`)
}

function webCryptoKeyAlgorithm(alg: OidcSigningAlgorithm): RsaHashedKeyGenParams | EcKeyGenParams {
  if (alg === 'RS256') {
    return {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([0x01, 0x00, 0x01]),
      hash: 'SHA-256',
    }
  }

  return {
    name: 'ECDSA',
    namedCurve: 'P-256',
  }
}

function webCryptoImportAlgorithm(alg: OidcSigningAlgorithm): RsaHashedImportParams | EcKeyImportParams {
  if (alg === 'RS256') {
    return {
      name: 'RSASSA-PKCS1-v1_5',
      hash: 'SHA-256',
    }
  }

  return {
    name: 'ECDSA',
    namedCurve: 'P-256',
  }
}

function webCryptoSignAlgorithm(alg: OidcSigningAlgorithm): AlgorithmIdentifier | EcdsaParams {
  if (alg === 'RS256') {
    return { name: 'RSASSA-PKCS1-v1_5' }
  }

  return { name: 'ECDSA', hash: 'SHA-256' }
}

/**
 * Generate a fresh RSA (RS256) or ECDSA P-256 (ES256) signing keypair via WebCrypto
 * with a deterministic RFC 7638 thumbprint `kid` (or custom `kid`).
 */
export async function generateOidcSigningKey(
  alg: OidcSigningAlgorithm = 'RS256',
  kid?: string,
): Promise<OidcSigningKey> {
  const keyPair = await crypto.subtle.generateKey(
    webCryptoKeyAlgorithm(alg),
    true,
    ['sign', 'verify'],
  ) as CryptoKeyPair

  const exportedPublic = await crypto.subtle.exportKey('jwk', keyPair.publicKey)
  const resolvedKid = kid ?? computeJwkThumbprint(exportedPublic)
  const publicJwk = extractPublicJwk(exportedPublic, alg, resolvedKid)

  return {
    kid: resolvedKid,
    alg,
    privateKey: keyPair.privateKey,
    publicKey: keyPair.publicKey,
    publicJwk,
  }
}

/**
 * Load an existing RSA or EC private JWK as an OIDC signing keypair.
 */
export async function loadOidcSigningKeyFromJwk(
  privateJwk: JsonWebKey & { kid?: string },
  options: { alg?: OidcSigningAlgorithm, kid?: string } = {},
): Promise<OidcSigningKey> {
  const alg: OidcSigningAlgorithm = options.alg
    ?? (privateJwk.alg === 'ES256' || privateJwk.kty === 'EC' ? 'ES256' : 'RS256')

  const importAlg = webCryptoImportAlgorithm(alg)
  const privateKey = await crypto.subtle.importKey('jwk', privateJwk, importAlg, true, ['sign'])

  // Strip private parameters before importing public key.
  const publicPart: JsonWebKey = { ...privateJwk }
  delete publicPart.d
  delete publicPart.p
  delete publicPart.q
  delete publicPart.dp
  delete publicPart.dq
  delete publicPart.qi
  delete publicPart.oth
  const publicKey = await crypto.subtle.importKey(
    'jwk',
    { ...publicPart, key_ops: ['verify'] },
    importAlg,
    true,
    ['verify'],
  )

  const resolvedKid = options.kid ?? (typeof privateJwk.kid === 'string' && privateJwk.kid ? privateJwk.kid : computeJwkThumbprint(publicPart))
  const publicJwk = extractPublicJwk(publicPart, alg, resolvedKid)

  return {
    kid: resolvedKid,
    alg,
    privateKey,
    publicKey,
    publicJwk,
  }
}

const defaultSigningKeyCache = new Map<OidcSigningAlgorithm, Promise<OidcSigningKey>>()
const ephemeralSigningKeys = new WeakSet<OidcSigningKey>()

function isProductionEnv(): boolean {
  const env = (process.env.APP_ENV || process.env.NODE_ENV || '').trim().toLowerCase()
  return env === 'production' || env === 'prod' || env === 'live'
}

/**
 * Return the process-wide default OIDC signing key for `alg`.
 * If `process.env.OIDC_SIGNING_PRIVATE_JWK` is set, loads it; otherwise generates
 * and caches an ephemeral dev keypair (failing closed in production).
 */
export async function getDefaultOidcSigningKey(
  alg: OidcSigningAlgorithm = 'RS256',
): Promise<OidcSigningKey> {
  const existing = defaultSigningKeyCache.get(alg)
  if (existing) {
    return await existing
  }

  const pending = (async () => {
    const envJwk = process.env.OIDC_SIGNING_PRIVATE_JWK

    if (envJwk) {
      const parsed = JSON.parse(envJwk) as JsonWebKey
      return await loadOidcSigningKeyFromJwk(parsed, { alg })
    }

    if (isProductionEnv()) {
      throw new Error('[auth/oidc] OIDC_SIGNING_PRIVATE_JWK must be configured in production; refusing to mint an ephemeral signing key.')
    }

    const generated = await generateOidcSigningKey(alg)
    ephemeralSigningKeys.add(generated)
    return generated
  })()

  defaultSigningKeyCache.set(alg, pending)

  try {
    return await pending
  }
  catch (err) {
    if (defaultSigningKeyCache.get(alg) === pending) {
      defaultSigningKeyCache.delete(alg)
    }

    throw err
  }
}

/** Override the default process-level OIDC signing key for `key.alg` (useful for key rotation or tests). */
export function setDefaultOidcSigningKey(key: OidcSigningKey): void {
  defaultSigningKeyCache.set(key.alg, Promise.resolve(key))
}

/** Reset all cached default OIDC signing keys so the next call re-loads or re-generates. */
export function resetDefaultOidcSigningKey(): void {
  defaultSigningKeyCache.clear()
}

/**
 * Build a public JWKS document (`{ keys: [...] }`) from one or more signing keys.
 */
export function buildJwksDocument(keys: readonly OidcSigningKey[]): OidcJwksDocument {
  return {
    keys: keys.map(k => ({ ...k.publicJwk })),
  }
}

/**
 * Create an HTTP `Response` for `/.well-known/jwks.json`.
 */
export async function createJwksResponse(
  keys?: readonly OidcSigningKey[],
): Promise<Response> {
  const resolvedKeys = keys && keys.length > 0 ? keys : [await getDefaultOidcSigningKey()]
  const hasEphemeral = resolvedKeys.some(k => ephemeralSigningKeys.has(k))
  return Response.json(buildJwksDocument(resolvedKeys), {
    status: 200,
    headers: {
      'Cache-Control': hasEphemeral ? 'no-store' : 'public, max-age=3600',
      'Content-Type': 'application/json; charset=utf-8',
    },
  })
}

/**
 * Derive the OpenID Connect Discovery 1.0 well-known path from the issuer URL.
 */
export function openidConfigurationMetadataPath(issuer: string): string {
  const issuerPath = new URL(issuer).pathname.replace(/^\/+|\/+$/g, '')
  return `${issuerPath ? `/${issuerPath}` : ''}/.well-known/openid-configuration`
}

/**
 * Build OpenID Connect Discovery 1.0 metadata (`/.well-known/openid-configuration`),
 * extending RFC 8414 OAuth Authorization Server metadata with OIDC fields.
 */
export function openidConfigurationMetadata(
  provider: ResolvedOAuthProviderConfig,
  options: OpenIdConfigurationOptions = {},
): OpenIdConfigurationMetadata {
  const base = oauthAuthorizationServerMetadata(provider)
  const issuerBase = provider.issuer.replace(/\/+$/, '')

  return {
    ...base,
    jwks_uri: options.jwksUri ?? `${issuerBase}/.well-known/jwks.json`,
    id_token_signing_alg_values_supported: options.idTokenSigningAlgs ? [...options.idTokenSigningAlgs] : ['RS256'],
    subject_types_supported: options.subjectTypes ? [...options.subjectTypes] : ['public'],
    claims_supported: options.claimsSupported ? [...options.claimsSupported] : [...DEFAULT_CLAIMS_SUPPORTED],
    userinfo_endpoint: options.userinfoEndpoint ?? `${issuerBase}/oauth/userinfo`,
  }
}

/**
 * Compute OIDC Core §3.1.3.6 `at_hash` for RS256 / ES256 (leftmost 128 bits of SHA-256).
 */
export function computeAtHash(accessToken: string): string {
  const digest = createHash('sha256').update(accessToken, 'ascii').digest()
  return digest.subarray(0, 16).toString('base64url')
}

/**
 * Issue a signed OpenID Connect JWT `id_token`.
 */
export async function issueIdToken(
  input: IssueIdTokenInput,
  signingKey?: OidcSigningKey,
): Promise<string> {
  const key = signingKey ?? await getDefaultOidcSigningKey()
  const iat = input.issuedAt ?? Math.floor(Date.now() / 1000)
  const expiresInSeconds = input.expiresInSeconds ?? 3600
  const exp = iat + expiresInSeconds

  const header: IdTokenHeader = {
    alg: key.alg,
    typ: 'JWT',
    kid: key.kid,
  }

  const payload: IdTokenPayload = {
    ...(input.claims ?? {}),
    iss: input.iss,
    sub: String(input.sub),
    aud: input.aud,
    iat,
    exp,
    ...(input.azp !== undefined ? { azp: input.azp } : {}),
    ...(input.nonce !== undefined ? { nonce: input.nonce } : {}),
    ...(input.authTime !== undefined ? { auth_time: input.authTime } : {}),
    ...(input.email !== undefined ? { email: input.email } : {}),
    ...(input.emailVerified !== undefined ? { email_verified: input.emailVerified } : {}),
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.picture !== undefined ? { picture: input.picture } : {}),
    ...(input.atHash !== undefined ? { at_hash: input.atHash } : {}),
  }

  const encodedHeader = base64UrlEncode(JSON.stringify(header))
  const encodedPayload = base64UrlEncode(JSON.stringify(payload))
  const signingInput = `${encodedHeader}.${encodedPayload}`

  const sigBuffer = await crypto.subtle.sign(
    webCryptoSignAlgorithm(key.alg),
    key.privateKey,
    new TextEncoder().encode(signingInput),
  )

  return `${signingInput}.${base64UrlEncode(new Uint8Array(sigBuffer))}`
}

function isSigningKey(entry: OidcSigningKey | OidcPublicJwk): entry is OidcSigningKey {
  return 'publicKey' in entry && 'privateKey' in entry
}

async function loadConfiguredDefaultKeysForVerification(): Promise<OidcSigningKey[]> {
  const keys: OidcSigningKey[] = []

  for (const promise of defaultSigningKeyCache.values()) {
    try {
      keys.push(await promise)
    }
    catch {
      // Ignore failed key loads during lookup
    }
  }

  if (keys.length === 0 && process.env.OIDC_SIGNING_PRIVATE_JWK) {
    try {
      const parsed = JSON.parse(process.env.OIDC_SIGNING_PRIVATE_JWK) as JsonWebKey & { kid?: string }
      const inferredAlg: OidcSigningAlgorithm = parsed.alg === 'ES256' || parsed.kty === 'EC' ? 'ES256' : 'RS256'
      const loaded = await loadOidcSigningKeyFromJwk(parsed, { alg: inferredAlg })
      defaultSigningKeyCache.set(loaded.alg, Promise.resolve(loaded))
      keys.push(loaded)
    }
    catch {
      // Fall through so caller receives a clean OidcTokenVerificationError
    }
  }

  return keys
}

async function resolveVerificationKey(
  kid: string,
  alg: OidcSigningAlgorithm,
  candidates?: Array<OidcSigningKey | OidcPublicJwk>,
): Promise<CryptoKey> {
  // Never generate or overwrite signing keys from an unauthenticated token header.
  const pool: Array<OidcSigningKey | OidcPublicJwk> = candidates && candidates.length > 0
    ? candidates
    : await loadConfiguredDefaultKeysForVerification()

  const match = pool.find(item => item.kid === kid && item.alg === alg)
    ?? (pool.length === 1 && !kid && pool[0]!.alg === alg ? pool[0] : undefined)

  if (!match) {
    throw new OidcTokenVerificationError(`No matching signing key found for kid "${kid}" and alg "${alg}".`)
  }

  if (isSigningKey(match)) {
    return match.publicKey
  }

  return await crypto.subtle.importKey(
    'jwk',
    { ...match, key_ops: ['verify'] },
    webCryptoImportAlgorithm(alg),
    false,
    ['verify'],
  )
}

/**
 * Verify a signed OIDC JWT `id_token` (signature, algorithm, expiry, issuer, audience, nonce).
 */
export async function verifyIdToken(
  token: string,
  options: VerifyIdTokenOptions = {},
): Promise<VerifiedIdToken> {
  const parts = token.split('.')
  if (parts.length !== 3) {
    throw new OidcTokenVerificationError('Malformed JWT: expected 3 dot-separated segments.')
  }

  const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string]

  let header: IdTokenHeader
  let payload: IdTokenPayload

  try {
    const rawHeader: unknown = JSON.parse(base64UrlDecode(encodedHeader).toString('utf8'))
    const rawPayload: unknown = JSON.parse(base64UrlDecode(encodedPayload).toString('utf8'))
    if (!rawHeader || typeof rawHeader !== 'object' || Array.isArray(rawHeader)
      || !rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
      throw new OidcTokenVerificationError('JWT header and payload must be JSON objects.')
    }

    header = rawHeader as IdTokenHeader
    payload = rawPayload as IdTokenPayload
  }
  catch (err) {
    if (err instanceof OidcTokenVerificationError) throw err

    throw new OidcTokenVerificationError('Failed to decode JWT header or payload.')
  }

  if (header.alg !== 'RS256' && header.alg !== 'ES256') {
    throw new OidcTokenVerificationError(`Unsupported or disallowed JWT algorithm: ${String(header.alg)}`)
  }

  const publicKey = await resolveVerificationKey(header.kid, header.alg, options.keys)
  const signature = new Uint8Array(base64UrlDecode(encodedSignature))
  const signingInput = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`)

  const validSig = await crypto.subtle.verify(
    webCryptoSignAlgorithm(header.alg),
    publicKey,
    signature,
    signingInput,
  )

  if (!validSig) {
    throw new OidcTokenVerificationError('Invalid JWT signature.')
  }

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000)
  const tolerance = options.clockToleranceSeconds ?? 0

  if (!Number.isFinite(now)) {
    throw new RangeError('nowSeconds must be a finite number.')
  }

  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new RangeError('clockToleranceSeconds must be a non-negative finite number.')
  }

  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || now - tolerance >= payload.exp) {
    throw new OidcTokenVerificationError('ID token has expired.')
  }

  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || now + tolerance < payload.nbf) {
      throw new OidcTokenVerificationError('ID token is not yet valid.')
    }
  }

  if (options.issuer !== undefined && payload.iss !== options.issuer) {
    throw new OidcTokenVerificationError(`Issuer mismatch: expected "${options.issuer}", received "${payload.iss}".`)
  }

  if (options.audience !== undefined) {
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
    if (!audiences.includes(options.audience)) {
      throw new OidcTokenVerificationError(`Audience mismatch: "${options.audience}" not in token aud.`)
    }
    // OIDC Core §3.1.3.7: Multi-audience ID tokens MUST contain an `azp` claim
    // matching the Client ID (`options.audience`), and any present `azp` must match.
    if (audiences.length > 1) {
      if (typeof payload.azp !== 'string' || payload.azp !== options.audience) {
        throw new OidcTokenVerificationError(
          `Authorized party (azp) mismatch: multi-audience ID token requires azp === "${options.audience}".`,
        )
      }
    }
    else if (payload.azp !== undefined && payload.azp !== options.audience) {
      throw new OidcTokenVerificationError(
        `Authorized party (azp) mismatch: expected "${options.audience}", received "${String(payload.azp)}".`,
      )
    }
  }

  if (options.nonce !== undefined && payload.nonce !== options.nonce) {
    throw new OidcTokenVerificationError('Nonce mismatch.')
  }

  return { header, payload }
}
