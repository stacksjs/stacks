import type { PersistentNonceStore } from './replay-nonce-store'
import { createHash, createPublicKey, randomUUID, sign, verify } from 'node:crypto'

export interface DpopPublicJwk {
  kty: 'OKP'
  crv: 'Ed25519'
  x: string
}

// eslint-disable-next-line ts/no-empty-object-type
export type DpopHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS' | (string & {})

export type DpopVerifyFailureReason =
  | 'malformed_dpop_jwt'
  | 'malformed_dpop_json'
  | 'invalid_dpop_header'
  | 'invalid_dpop_signature'
  | 'jkt_thumbprint_mismatch'
  | 'htm_mismatch'
  | 'htu_mismatch'
  | 'invalid_htu'
  | 'dpop_iat_out_of_window'
  | 'ath_access_token_mismatch'
  | 'missing_jti'
  | 'dpop_jti_replay'

export interface CreateDpopProofInput {
  htm: DpopHttpMethod
  htu: string
  publicJwk: DpopPublicJwk
  privateKeyPem: string
  accessToken?: string
  jti?: string
  iatSec?: number
}

export interface VerifyDpopProofInput {
  proofJwt: string
  expectedHtm: DpopHttpMethod
  expectedHtu: string
  accessToken?: string
  expectedJkt?: string
  nowSec?: number
  maxAgeSec?: number
  seenJti?: Set<string>
  nonceStore?: PersistentNonceStore
}

export type VerifyDpopProofResult =
  | { valid: true, jkt: string, jti: string, reason?: undefined }
  | { valid: false, reason: DpopVerifyFailureReason, jkt?: string, jti?: string }

function b64u(input: string | Uint8Array): string {
  return Buffer.from(input).toString('base64url')
}

function normalizeHtu(rawUrl: string): string {
  const u = new URL(rawUrl)
  u.search = ''
  u.hash = ''
  return u.toString()
}

/** RFC 7638 JWK Thumbprint for OKP Ed25519 keys. */
export function computeJwkThumbprint(jwk: DpopPublicJwk): string {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x })
  return createHash('sha256').update(canonical, 'utf8').digest('base64url')
}

export function createDpopProof(input: CreateDpopProofInput): string {
  const header = {
    typ: 'dpop+jwt',
    alg: 'EdDSA',
    jwk: { kty: input.publicJwk.kty, crv: input.publicJwk.crv, x: input.publicJwk.x },
  }
  const payload: Record<string, unknown> = {
    jti: input.jti ?? randomUUID(),
    htm: input.htm.toUpperCase(),
    htu: normalizeHtu(input.htu),
    iat: input.iatSec ?? Math.floor(Date.now() / 1000),
  }

  if (input.accessToken) {
    payload.ath = createHash('sha256').update(input.accessToken, 'utf8').digest('base64url')
  }

  const signingInput = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`
  const sig = sign(null, Buffer.from(signingInput, 'utf8'), input.privateKeyPem)
  return `${signingInput}.${b64u(sig)}`
}

const PRIVATE_JWK_KEYS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'k'] as const

export function verifyDpopProof(input: VerifyDpopProofInput): VerifyDpopProofResult {
  if (typeof input.proofJwt !== 'string') return { valid: false, reason: 'malformed_dpop_jwt' }

  const parts = input.proofJwt.trim().split('.')
  if (parts.length !== 3) return { valid: false, reason: 'malformed_dpop_jwt' }

  const [hB64, pB64, sB64] = parts
  if (!/^[A-Za-z0-9_-]+$/.test(hB64!) || !/^[A-Za-z0-9_-]+$/.test(pB64!) || !/^[A-Za-z0-9_-]+$/.test(sB64!)) {
    return { valid: false, reason: 'malformed_dpop_jwt' }
  }

  let rawHeader: unknown
  let rawPayload: unknown

  try {
    rawHeader = JSON.parse(Buffer.from(hB64!, 'base64url').toString('utf8'))
    rawPayload = JSON.parse(Buffer.from(pB64!, 'base64url').toString('utf8'))
  }
  catch {
    return { valid: false, reason: 'malformed_dpop_json' }
  }

  if (
    !rawHeader || typeof rawHeader !== 'object' || Array.isArray(rawHeader)
    || !rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)
  ) {
    return { valid: false, reason: 'malformed_dpop_json' }
  }

  const header = rawHeader as { typ?: string, alg?: string, jwk?: DpopPublicJwk & Record<string, unknown> }
  const payload = rawPayload as { jti?: string, htm?: string, htu?: string, iat?: number, ath?: string }

  if (
    header.typ !== 'dpop+jwt'
    || header.alg !== 'EdDSA'
    || !header.jwk
    || typeof header.jwk !== 'object'
    || Array.isArray(header.jwk)
    || header.jwk.kty !== 'OKP'
    || header.jwk.crv !== 'Ed25519'
    || typeof header.jwk.x !== 'string'
    || PRIVATE_JWK_KEYS.some(k => k in header.jwk!)
  ) {
    return { valid: false, reason: 'invalid_dpop_header' }
  }

  // Require canonical unpadded 32-byte Ed25519 public key encoding so jkt/jti cannot be aliased.
  const xBytes = Buffer.from(header.jwk.x, 'base64url')
  if (xBytes.length !== 32 || xBytes.toString('base64url') !== header.jwk.x) {
    return { valid: false, reason: 'invalid_dpop_header' }
  }

  const sigBytes = Buffer.from(sB64!, 'base64url')
  if (sigBytes.length !== 64 || sigBytes.toString('base64url') !== sB64) {
    return { valid: false, reason: 'invalid_dpop_signature' }
  }

  let sigOk = false

  try {
    const pubKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: header.jwk.x } as JsonWebKey, format: 'jwk' })
    sigOk = verify(null, Buffer.from(`${hB64}.${pB64}`, 'utf8'), pubKey, sigBytes)
  }
  catch {
    sigOk = false
  }

  if (!sigOk) return { valid: false, reason: 'invalid_dpop_signature' }

  const jkt = computeJwkThumbprint(header.jwk)
  if (input.expectedJkt && jkt !== input.expectedJkt) {
    return { valid: false, jkt, reason: 'jkt_thumbprint_mismatch' }
  }

  if ((payload.htm ?? '').toUpperCase() !== input.expectedHtm.toUpperCase()) {
    return { valid: false, jkt, reason: 'htm_mismatch' }
  }

  try {
    if (normalizeHtu(payload.htu ?? '') !== normalizeHtu(input.expectedHtu)) {
      return { valid: false, jkt, reason: 'htu_mismatch' }
    }
  }
  catch {
    return { valid: false, jkt, reason: 'invalid_htu' }
  }

  const nowSec = typeof input.nowSec === 'number' && Number.isFinite(input.nowSec)
    ? input.nowSec
    : Math.floor(Date.now() / 1000)
  const maxAge = typeof input.maxAgeSec === 'number' && Number.isFinite(input.maxAgeSec) && input.maxAgeSec > 0
    ? input.maxAgeSec
    : 120

  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || Math.abs(nowSec - payload.iat) > maxAge) {
    return { valid: false, jkt, reason: 'dpop_iat_out_of_window' }
  }

  if (input.accessToken) {
    const expectedAth = createHash('sha256').update(input.accessToken, 'utf8').digest('base64url')
    if (payload.ath !== expectedAth) {
      return { valid: false, jkt, reason: 'ath_access_token_mismatch' }
    }
  }

  if (typeof payload.jti !== 'string' || payload.jti.trim().length < 4 || payload.jti.length > 256)
    return { valid: false, jkt, reason: 'missing_jti' }

  const replayKey = `${jkt}:${payload.jti}`

  if (input.nonceStore) {
    const nowMs = nowSec * 1000
    const expiresAtMs = Math.max(nowSec, payload.iat) * 1000 + maxAge * 1000
    if (!input.nonceStore.consume(replayKey, expiresAtMs, nowMs)) {
      return { valid: false, jkt, jti: payload.jti, reason: 'dpop_jti_replay' }
    }
  }
  else if (input.seenJti) {
    if (input.seenJti.has(replayKey) || input.seenJti.has(payload.jti)) {
      return { valid: false, jkt, jti: payload.jti, reason: 'dpop_jti_replay' }
    }

    input.seenJti.add(replayKey)
  }

  return { valid: true, jkt, jti: payload.jti }
}
