import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'

/**
 * Zero-Trust mTLS Client Certificate Fingerprint Pinning & Expiry Guard.
 *
 * Validates proxy-terminated client X.509 certificate SHA-256 fingerprints
 * (`X-Client-Cert-SHA256`), checks common-name allowlists, and flags certificates
 * approaching expiry before docks or edge agents lose connectivity.
 */

export interface MtlsPinPolicy {
  pinnedFingerprintsSha256: string[]
  allowedCommonNames?: string[]
  minDaysRemaining?: number
}

export interface MtlsVerificationResult {
  valid: boolean
  matchedFingerprint: string | null
  daysRemaining: number | null
  renewalWarning: boolean
  reason?: string
}

function normalizeHex(raw: string): string {
  return raw.trim().replace(/^sha256[:=]/i, '').replace(/:/g, '').toLowerCase()
}

function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

export function verifyMtlsClientPin(
  client: {
    fingerprintSha256: string
    commonName?: string
    notAfterIso?: string
  },
  policy: MtlsPinPolicy,
  nowMs: number = Date.now(),
): MtlsVerificationResult {
  const presented = normalizeHex(client.fingerprintSha256)
  if (!/^[a-f0-9]{64}$/.test(presented))
    return { valid: false, matchedFingerprint: null, daysRemaining: null, renewalWarning: false, reason: 'invalid_fingerprint_format' }

  const matched = policy.pinnedFingerprintsSha256
    .map(normalizeHex)
    .find(pin => /^[a-f0-9]{64}$/.test(pin) && safeEqualHex(pin, presented))

  if (!matched)
    return { valid: false, matchedFingerprint: null, daysRemaining: null, renewalWarning: false, reason: 'fingerprint_not_pinned' }

  if (policy.allowedCommonNames && policy.allowedCommonNames.length > 0) {
    const cn = (client.commonName ?? '').trim()
    if (!policy.allowedCommonNames.includes(cn))
      return { valid: false, matchedFingerprint: matched, daysRemaining: null, renewalWarning: false, reason: 'common_name_mismatch' }
  }

  let daysRemaining: number | null = null
  let renewalWarning = false

  if (client.notAfterIso) {
    const expMs = Date.parse(client.notAfterIso)
    if (!Number.isFinite(expMs))
      return { valid: false, matchedFingerprint: matched, daysRemaining: null, renewalWarning: true, reason: 'invalid_expiry_timestamp' }

    daysRemaining = Number(((expMs - nowMs) / 86_400_000).toFixed(1))
    if (daysRemaining <= 0)
      return { valid: false, matchedFingerprint: matched, daysRemaining, renewalWarning: true, reason: 'certificate_expired' }

    if (daysRemaining <= (policy.minDaysRemaining ?? 21))
      renewalWarning = true
  }

  return { valid: true, matchedFingerprint: matched, daysRemaining, renewalWarning }
}
