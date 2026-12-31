import { X509Certificate } from 'node:crypto'

/**
 * X.509 PEM Certificate Expiry, Hostname & Issuer Chain Guard.
 *
 * Uses Node's native `X509Certificate` parser to validate leaf and optional CA
 * certificates for validity window, minimum renewal headroom, hostname/SAN
 * matching, and cryptographic issuer signature verification.
 */

export interface CertChainValidationOptions {
  leafCertPem: string
  caCertPem?: string
  expectedHost?: string
  minRemainingDays?: number
  nowMs?: number
}

export interface CertChainValidationResult {
  valid: boolean
  subject: string
  issuer: string
  fingerprint256: string
  validFrom: string
  validTo: string
  remainingDays: number
  failures: string[]
}

export function validateCertificateChain(options: CertChainValidationOptions): CertChainValidationResult {
  const failures: string[] = []
  const nowMs = options.nowMs ?? Date.now()
  const minRemainingDays = options.minRemainingDays ?? 30

  if (!Number.isFinite(nowMs) || nowMs <= 0) {
    failures.push('Validation reference clock nowMs must be a positive finite epoch millisecond value')
  }

  if (!Number.isFinite(minRemainingDays) || minRemainingDays < 0) {
    failures.push('minRemainingDays must be a finite non-negative number')
  }

  let leaf: X509Certificate

  try {
    leaf = new X509Certificate(options.leafCertPem)
  }
  catch {
    return {
      valid: false,
      subject: '',
      issuer: '',
      fingerprint256: '',
      validFrom: '',
      validTo: '',
      remainingDays: 0,
      failures: [...failures, 'Failed to parse leaf X.509 PEM certificate'],
    }
  }

  const fromMs = Date.parse(leaf.validFrom)
  const toMs = Date.parse(leaf.validTo)
  const remainingDays = Number.isFinite(toMs) && Number.isFinite(nowMs) ? Math.floor((toMs - nowMs) / 86_400_000) : 0

  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
    failures.push('Leaf certificate has invalid validity dates')
  }
  else if (Number.isFinite(nowMs)) {
    if (nowMs < fromMs) {
      failures.push(`Certificate is not yet valid (validFrom=${leaf.validFrom})`)
    }

    if (nowMs >= toMs) {
      failures.push(`Certificate has expired (validTo=${leaf.validTo})`)
    }
    else if (Number.isFinite(minRemainingDays) && remainingDays < minRemainingDays) {
      failures.push(`Certificate expires in ${remainingDays} day(s), below ${minRemainingDays}-day renewal headroom`)
    }
  }

  if (options.expectedHost) {
    const matched = leaf.checkHost(options.expectedHost)

    if (!matched) {
      failures.push(`Certificate SAN/CN does not match expected host "${options.expectedHost}"`)
    }
  }

  if (options.caCertPem) {
    try {
      const ca = new X509Certificate(options.caCertPem)

      if (!ca.ca) {
        failures.push('CA certificate does not assert BasicConstraints CA:TRUE')
      }

      const caFromMs = Date.parse(ca.validFrom)
      const caToMs = Date.parse(ca.validTo)

      if (!Number.isFinite(caFromMs) || !Number.isFinite(caToMs)) {
        failures.push('CA certificate has invalid validity dates')
      }
      else if (Number.isFinite(nowMs)) {
        if (nowMs < caFromMs) {
          failures.push(`CA certificate is not yet valid (validFrom=${ca.validFrom})`)
        }

        if (nowMs >= caToMs) {
          failures.push(`CA certificate has expired (validTo=${ca.validTo})`)
        }
      }

      if (!leaf.checkIssued(ca) || !leaf.verify(ca.publicKey)) {
        failures.push('Leaf certificate was not cryptographically issued by the provided CA certificate')
      }
    }
    catch {
      failures.push('Failed to parse CA X.509 PEM certificate')
    }
  }

  return {
    valid: failures.length === 0,
    subject: leaf.subject,
    issuer: leaf.issuer,
    fingerprint256: leaf.fingerprint256,
    validFrom: leaf.validFrom,
    validTo: leaf.validTo,
    remainingDays,
    failures,
  }
}
