import { sign, verify } from 'node:crypto'

export interface EntitlementPayload {
  subjectId: string
  hardwareId?: string
  tier: string
  features: string[]
  maxSeats?: number
  issuedAt: string
  expiresAt: string
  issuer: string
}

export interface VerifyEntitlementResult {
  valid: boolean
  payload?: EntitlementPayload
  reason?: 'malformed_token' | 'invalid_signature' | 'expired' | 'hardware_mismatch' | 'subject_mismatch'
  daysRemaining?: number
}

function b64uEncode(input: string | Uint8Array): string {
  return Buffer.from(input).toString('base64url')
}

function b64uDecode(input: string): Buffer {
  return Buffer.from(input, 'base64url')
}

export function signEntitlementToken(payload: EntitlementPayload, privateKeyPem: string): string {
  const headerB64 = b64uEncode(JSON.stringify({ alg: 'Ed25519', typ: 'STX-ENTITLEMENT-V1' }))
  const payloadB64 = b64uEncode(JSON.stringify(payload))
  const signingInput = `${headerB64}.${payloadB64}`
  const sig = sign(null, Buffer.from(signingInput, 'utf8'), privateKeyPem)
  return `${signingInput}.${b64uEncode(sig)}`
}

export function verifyEntitlementToken(
  token: string,
  publicKeyPem: string,
  options: { expectedHardwareId?: string, expectedSubjectId?: string, nowMs?: number } = {},
): VerifyEntitlementResult {
  const parts = token.trim().split('.')
  if (parts.length !== 3) {
    return { valid: false, reason: 'malformed_token' }
  }

  const [headerB64, payloadB64, sigB64] = parts
  const signingInput = `${headerB64}.${payloadB64}`

  let header: { alg?: string, typ?: string }

  try {
    header = JSON.parse(b64uDecode(headerB64!).toString('utf8')) as { alg?: string, typ?: string }
  }
  catch {
    return { valid: false, reason: 'malformed_token' }
  }

  if (header.alg !== 'Ed25519' || header.typ !== 'STX-ENTITLEMENT-V1') {
    return { valid: false, reason: 'malformed_token' }
  }

  let sigOk = false

  try {
    sigOk = verify(null, Buffer.from(signingInput, 'utf8'), publicKeyPem, b64uDecode(sigB64!))
  }
  catch {
    sigOk = false
  }

  if (!sigOk) {
    return { valid: false, reason: 'invalid_signature' }
  }

  let payload: EntitlementPayload

  try {
    payload = JSON.parse(b64uDecode(payloadB64!).toString('utf8')) as EntitlementPayload
  }
  catch {
    return { valid: false, reason: 'malformed_token' }
  }

  const nowMs = options.nowMs ?? Date.now()
  const expMs = Date.parse(payload.expiresAt)
  if (!Number.isFinite(expMs) || nowMs >= expMs) {
    return { valid: false, payload, reason: 'expired', daysRemaining: 0 }
  }

  if (options.expectedSubjectId && payload.subjectId !== options.expectedSubjectId) {
    return { valid: false, payload, reason: 'subject_mismatch' }
  }

  if (options.expectedHardwareId && (!payload.hardwareId || payload.hardwareId !== options.expectedHardwareId)) {
    return { valid: false, payload, reason: 'hardware_mismatch' }
  }

  return {
    valid: true,
    payload,
    daysRemaining: Number(((expMs - nowMs) / 86_400_000).toFixed(1)),
  }
}

export function hasEntitlementFeature(payload: EntitlementPayload, feature: string): boolean {
  return payload.features.includes('*') || payload.features.includes(feature)
}
