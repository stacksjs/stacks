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

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function fromBase64Url(input: string): Buffer {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4)
  return Buffer.from(padded, 'base64')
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
  const parts = compactDetachedJws.split('.')
  if (parts.length !== 3 || parts[1] !== '') {
    return { valid: false, reason: 'Invalid detached JWS format (expected header..signature)' }
  }
  const [encodedHeader, , encodedSig] = parts
  if (!encodedHeader || !encodedSig) {
    return { valid: false, reason: 'Missing JWS protected header or signature segment' }
  }

  let header: DetachedJwsHeader
  try {
    header = JSON.parse(fromBase64Url(encodedHeader).toString('utf8')) as DetachedJwsHeader
  }
  catch {
    return { valid: false, reason: 'Malformed base64url JWS protected header' }
  }

  if (header.alg !== 'EdDSA' || header.b64 !== false || !Array.isArray(header.crit) || !header.crit.includes('b64')) {
    return { valid: false, header, reason: 'Unsupported detached JWS header parameters' }
  }

  try {
    const payloadBytes = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload)
    const signingInput = Buffer.concat([
      Buffer.from(`${encodedHeader}.`, 'ascii'),
      payloadBytes,
    ])
    const sigBytes = fromBase64Url(encodedSig)
    const ok = verify(null, signingInput, publicKeyPem, sigBytes)
    return ok ? { valid: true, header } : { valid: false, header, reason: 'Ed25519 signature verification failed' }
  }
  catch {
    return { valid: false, header, reason: 'Signature verification error' }
  }
}
