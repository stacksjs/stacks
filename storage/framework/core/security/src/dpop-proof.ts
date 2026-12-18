import { createHash, createPublicKey, randomUUID, sign, verify } from 'node:crypto'

export interface DpopPublicJwk {
  kty: 'OKP'
  crv: 'Ed25519'
  x: string
}

export interface CreateDpopProofInput {
  htm: string
  htu: string
  publicJwk: DpopPublicJwk
  privateKeyPem: string
  accessToken?: string
  jti?: string
  iatSec?: number
}

export interface VerifyDpopProofInput {
  proofJwt: string
  expectedHtm: string
  expectedHtu: string
  accessToken?: string
  expectedJkt?: string
  nowSec?: number
  maxAgeSec?: number
  seenJti?: Set<string>
}

export interface VerifyDpopProofResult {
  valid: boolean
  jkt?: string
  jti?: string
  reason?: string
}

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

export function verifyDpopProof(input: VerifyDpopProofInput): VerifyDpopProofResult {
  const parts = input.proofJwt.trim().split('.')
  if (parts.length !== 3) return { valid: false, reason: 'malformed_dpop_jwt' }
  const [hB64, pB64, sB64] = parts

  let header: { typ?: string, alg?: string, jwk?: DpopPublicJwk }
  let payload: { jti?: string, htm?: string, htu?: string, iat?: number, ath?: string }
  try {
    header = JSON.parse(Buffer.from(hB64!, 'base64url').toString('utf8'))
    payload = JSON.parse(Buffer.from(pB64!, 'base64url').toString('utf8'))
  }
  catch {
    return { valid: false, reason: 'malformed_dpop_json' }
  }

  if (
    header.typ !== 'dpop+jwt'
    || header.alg !== 'EdDSA'
    || !header.jwk
    || header.jwk.kty !== 'OKP'
    || header.jwk.crv !== 'Ed25519'
    || 'd' in header.jwk
  ) {
    return { valid: false, reason: 'invalid_dpop_header' }
  }

  let sigOk = false
  try {
    const pubKey = createPublicKey({ key: header.jwk as unknown as JsonWebKey, format: 'jwk' })
    sigOk = verify(null, Buffer.from(`${hB64}.${pB64}`, 'utf8'), pubKey, Buffer.from(sB64!, 'base64url'))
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

  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000)
  const maxAge = input.maxAgeSec ?? 120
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
  if (input.seenJti) {
    if (input.seenJti.has(payload.jti)) {
      return { valid: false, jkt, jti: payload.jti, reason: 'dpop_jti_replay' }
    }
    input.seenJti.add(payload.jti)
  }

  return { valid: true, jkt, jti: payload.jti }
}
