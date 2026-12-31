import { Buffer } from 'node:buffer'
import { sign, verify } from 'node:crypto'

/**
 * RFC 7797 Detached-Payload Ed25519 JWS Compact Signatures.
 *
 * Produces `base64url(protectedHeader)..base64url(signature)` so large binary
 * payloads (orthomosaics, ISOXML bundles, compliance archives) can be signed
 * and verified without base64-duplicating the payload inside the JWS token.
 */

export interface DetachedJwsHeader {
  alg: 'EdDSA'
  b64: false
  crit: ['b64']
  kid?: string
  typ?: string
  iat?: number
}

export interface DetachedJwsVerifyResult {
  valid: boolean
  header?: DetachedJwsHeader
  reason?: string
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function fromBase64Url(input: string): Buffer | null {
  if (!BASE64URL_RE.test(input) || input.length % 4 === 1) return null

  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4)
  const buf = Buffer.from(padded, 'base64')
  // Reject non-canonical trailing bits (malleability) by requiring exact round-trip equality.
  if (toBase64Url(buf) !== input) return null

  return buf
}

export function signDetachedJws(
  payload: Uint8Array | Buffer | string,
  privateKeyPem: string,
  options?: { kid?: string, typ?: string, iat?: number },
): string {
  const header: DetachedJwsHeader = {
    alg: 'EdDSA',
    b64: false,
    crit: ['b64'],
    ...(options?.kid ? { kid: options.kid } : {}),
    ...(options?.typ ? { typ: options.typ } : {}),
    ...(options?.iat !== undefined ? { iat: options.iat } : {}),
  }
  const encodedHeader = toBase64Url(Buffer.from(JSON.stringify(header), 'utf8'))
  const payloadBytes = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload)
  const signingInput = Buffer.concat([
    Buffer.from(`${encodedHeader}.`, 'ascii'),
    payloadBytes,
  ])
  const signature = sign(null, signingInput, privateKeyPem)
  return `${encodedHeader}..${toBase64Url(signature)}`
}

export function verifyDetachedJws(
  compactDetachedJws: string,
  payload: Uint8Array | Buffer | string,
  publicKeyPem: string,
): DetachedJwsVerifyResult {
  if (typeof compactDetachedJws !== 'string') {
    return { valid: false, reason: 'Invalid detached JWS format (expected string)' }
  }

  const parts = compactDetachedJws.split('.')
  if (parts.length !== 3 || parts[1] !== '') {
    return { valid: false, reason: 'Invalid detached JWS format (expected header..signature)' }
  }

  const [encodedHeader, , encodedSig] = parts
  if (!encodedHeader || !encodedSig) {
    return { valid: false, reason: 'Missing JWS protected header or signature segment' }
  }

  const headerBytes = fromBase64Url(encodedHeader)
  if (!headerBytes) {
    return { valid: false, reason: 'Invalid base64url encoding in JWS protected header' }
  }

  let parsed: unknown

  try {
    parsed = JSON.parse(headerBytes.toString('utf8'))
  }
  catch {
    return { valid: false, reason: 'Malformed base64url JWS protected header' }
  }

  const raw = (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
    ? parsed as Record<string, unknown>
    : null
  const crit: unknown[] | null = raw && Array.isArray(raw.crit) ? raw.crit : null

  // RFC 7515 §4.1.11: reject any unknown critical header extensions
  if (
    !raw
    || raw.alg !== 'EdDSA'
    || raw.b64 !== false
    || !crit
    || crit.length === 0
    || !crit.includes('b64')
    || !crit.every(item => item === 'b64')
  ) {
    return { valid: false, reason: 'Unsupported detached JWS header parameters' }
  }

  const header = raw as unknown as DetachedJwsHeader

  const sigBytes = fromBase64Url(encodedSig)
  if (!sigBytes || sigBytes.length !== 64) {
    return { valid: false, header, reason: 'Invalid Ed25519 detached JWS signature encoding or length' }
  }

  try {
    const payloadBytes = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload)
    const signingInput = Buffer.concat([
      Buffer.from(`${encodedHeader}.`, 'ascii'),
      payloadBytes,
    ])
    const ok = verify(null, signingInput, publicKeyPem, sigBytes)
    return ok ? { valid: true, header } : { valid: false, header, reason: 'Ed25519 signature verification failed' }
  }
  catch {
    return { valid: false, header, reason: 'Signature verification error' }
  }
}
