import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'

export interface MacaroonToken {
  location: string
  identifier: string
  caveats: string[]
  signatureHex: string
}

export interface VerifyMacaroonResult {
  valid: boolean
  failedCaveat?: string
  reason?: 'signature_mismatch' | 'caveat_failed' | 'invalid_token'
}

const MAX_MACAROON_CAVEATS = 64
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i

function hmacHex(key: string | Buffer, data: string): string {
  return createHmac('sha256', key).update(data, 'utf8').digest('hex')
}

function canonicalRootPreimage(location: string, identifier: string): string {
  return JSON.stringify(['stacks:macaroon:v1', location, identifier])
}

export function mintMacaroon(location: string, identifier: string, rootKey: string): MacaroonToken {
  if (typeof rootKey !== 'string' || rootKey.trim().length === 0) {
    throw new RangeError('Macaroon rootKey must be a non-empty string')
  }

  if (typeof location !== 'string' || location.trim().length === 0) {
    throw new RangeError('Macaroon location must be a non-empty string')
  }

  if (typeof identifier !== 'string' || identifier.trim().length === 0) {
    throw new RangeError('Macaroon identifier must be a non-empty string')
  }

  const sig = hmacHex(rootKey, canonicalRootPreimage(location, identifier))
  return {
    location,
    identifier,
    caveats: [],
    signatureHex: sig,
  }
}

/**
 * Offline attenuation: any bearer can append a narrower caveat (e.g. `parcel=North`
 * or `expires_before=2026-12-31T00:00:00Z`) by chaining HMAC over the current signature.
 */
export function addMacaroonCaveat(token: MacaroonToken, caveat: string): MacaroonToken {
  if (!token || typeof token !== 'object' || !Array.isArray(token.caveats) || typeof token.signatureHex !== 'string' || !HEX_SHA256_RE.test(token.signatureHex)) {
    throw new RangeError('Macaroon token must have a valid 64-hex signature and caveats array')
  }

  if (token.caveats.length >= MAX_MACAROON_CAVEATS) {
    throw new RangeError(`Macaroon cannot exceed ${MAX_MACAROON_CAVEATS} caveats`)
  }

  const clean = typeof caveat === 'string' ? caveat.trim() : ''
  if (!clean) throw new Error('Macaroon caveat must not be empty')

  const nextSig = hmacHex(Buffer.from(token.signatureHex, 'hex'), clean)
  return {
    location: token.location,
    identifier: token.identifier,
    caveats: [...token.caveats, clean],
    signatureHex: nextSig,
  }
}

export function verifyMacaroon(
  token: MacaroonToken,
  rootKey: string,
  predicateEvaluator: (caveat: string) => boolean,
): VerifyMacaroonResult {
  if (typeof rootKey !== 'string' || rootKey.trim().length === 0) {
    return { valid: false, reason: 'invalid_token' }
  }

  if (
    !token
    || typeof token !== 'object'
    || typeof token.location !== 'string'
    || typeof token.identifier !== 'string'
    || !Array.isArray(token.caveats)
    || token.caveats.length > MAX_MACAROON_CAVEATS
    || typeof token.signatureHex !== 'string'
    || !HEX_SHA256_RE.test(token.signatureHex)
  ) {
    return { valid: false, reason: 'invalid_token' }
  }

  let expectedSig = hmacHex(rootKey, canonicalRootPreimage(token.location, token.identifier))

  for (const caveat of token.caveats) {
    if (typeof caveat !== 'string' || caveat.trim().length === 0) {
      return { valid: false, reason: 'invalid_token' }
    }

    expectedSig = hmacHex(Buffer.from(expectedSig, 'hex'), caveat)
  }

  const actualDigest = Buffer.from(token.signatureHex, 'hex')
  const expectedDigest = Buffer.from(expectedSig, 'hex')
  if (actualDigest.length !== 32 || expectedDigest.length !== 32 || !timingSafeEqual(actualDigest, expectedDigest)) {
    return { valid: false, reason: 'signature_mismatch' }
  }

  for (const caveat of token.caveats) {
    if (!predicateEvaluator(caveat)) {
      return { valid: false, failedCaveat: caveat, reason: 'caveat_failed' }
    }
  }

  return { valid: true }
}
