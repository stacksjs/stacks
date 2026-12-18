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
  reason?: 'signature_mismatch' | 'caveat_failed'
}

function hmacHex(key: string | Buffer, data: string): string {
  return createHmac('sha256', key).update(data, 'utf8').digest('hex')
}

export function mintMacaroon(location: string, identifier: string, rootKey: string): MacaroonToken {
  const sig = hmacHex(rootKey, `${location}:${identifier}`)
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
  const clean = caveat.trim()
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
  let expectedSig = hmacHex(rootKey, `${token.location}:${token.identifier}`)
  for (const caveat of token.caveats) {
    expectedSig = hmacHex(Buffer.from(expectedSig, 'hex'), caveat)
  }
  const a = Buffer.from(token.signatureHex.toLowerCase(), 'utf8')
  const b = Buffer.from(expectedSig.toLowerCase(), 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false, reason: 'signature_mismatch' }
  }
  for (const caveat of token.caveats) {
    if (!predicateEvaluator(caveat)) {
      return { valid: false, failedCaveat: caveat, reason: 'caveat_failed' }
    }
  }
  return { valid: true }
}
