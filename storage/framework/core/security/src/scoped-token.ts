import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * Prefixed, scoped machine API tokens (`<prefix>_<keyId>_<secret>`).
 *
 * Stores only the SHA-256 digest and display prefix so leaked databases never
 * reveal usable credentials. Supports constant-time verification, scope checks,
 * expiry enforcement, and grace-window rotation.
 */

export interface ScopedTokenRecord {
  id: string
  prefix: string
  tokenHash: string
  previousTokenHash?: string | null
  previousValidUntil?: string | null
  label: string
  scopes: string[]
  createdAt: string
  expiresAt?: string | null
  revokedAt?: string | null
}

export interface IssuedScopedToken {
  plaintext: string
  record: ScopedTokenRecord
}

export function hashScopedToken(plaintext: string): string {
  return createHash('sha256').update(plaintext, 'utf8').digest('hex')
}

export function issueScopedToken(options: {
  namespace?: string
  label: string
  scopes: readonly string[]
  expiresInDays?: number
  now?: Date
}): IssuedScopedToken {

  const ns = (options.namespace || 'stx_live').replace(/[^a-z0-9_]/gi, '').slice(0, 16) || 'stx_live'
  const keyId = randomBytes(4).toString('hex')
  const secret = randomBytes(24).toString('base64url')
  const plaintext = `${ns}_${keyId}_${secret}`
  const now = options.now ?? new Date()
  const expiresAt = options.expiresInDays && options.expiresInDays > 0
    ? new Date(now.getTime() + options.expiresInDays * 86_400_000).toISOString()
    : null

  return {
    plaintext,
    record: {
      id: `tok_${keyId}`,
      prefix: `${ns}_${keyId}`,
      tokenHash: hashScopedToken(plaintext),
      label: options.label.trim().slice(0, 120) || 'API Token',
      scopes: [...new Set(options.scopes.map(s => s.trim()).filter(Boolean))],
      createdAt: now.toISOString(),
      expiresAt,
      revokedAt: null,
    },
  }
}

export function rotateScopedToken(
  existing: ScopedTokenRecord,
  options: { namespace?: string, graceMinutes?: number, now?: Date } = {},
): IssuedScopedToken {
  const now = options.now ?? new Date()
  const graceMs = Math.max(0, options.graceMinutes ?? 60) * 60_000
  const issued = issueScopedToken({
    namespace: options.namespace ?? existing.prefix.split('_').slice(0, 2).join('_'),
    label: existing.label,
    scopes: existing.scopes,
    now,
  })
  return {
    plaintext: issued.plaintext,
    record: {
      ...issued.record,
      id: existing.id,
      previousTokenHash: existing.tokenHash,
      previousValidUntil: graceMs > 0 ? new Date(now.getTime() + graceMs).toISOString() : null,
      expiresAt: existing.expiresAt ?? null,
    },
  }
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

function digestMatches(aHex: string, bHex: string): boolean {
  if (!SHA256_HEX_RE.test(aHex) || !SHA256_HEX_RE.test(bHex))
    return false

  const bufA = Buffer.from(aHex, 'hex')
  const bufB = Buffer.from(bHex, 'hex')
  if (bufA.length !== 32 || bufB.length !== 32)
    return false

  return timingSafeEqual(bufA, bufB)
}

export function verifyScopedToken(
  plaintext: string,
  record: ScopedTokenRecord,
  requiredScope?: string,
  now: Date = new Date(),
): { valid: boolean, reason?: string, usedPreviousKey?: boolean } {
  if (record.revokedAt)
    return { valid: false, reason: 'Token has been revoked.' }

  if (record.expiresAt) {
    const expMs = new Date(record.expiresAt).getTime()
    if (!Number.isFinite(expMs) || expMs <= now.getTime())
      return { valid: false, reason: 'Token has expired.' }
  }

  const candidateHash = hashScopedToken(plaintext.trim())
  const primaryMatch = digestMatches(candidateHash, record.tokenHash)
  let previousMatch = false

  if (!primaryMatch && record.previousTokenHash && record.previousValidUntil) {
    const graceMs = new Date(record.previousValidUntil).getTime()
    if (Number.isFinite(graceMs) && graceMs > now.getTime())
      previousMatch = digestMatches(candidateHash, record.previousTokenHash)
  }

  if (!primaryMatch && !previousMatch)
    return { valid: false, reason: 'Invalid API token.' }

  if (requiredScope && !hasTokenScope(record, requiredScope))
    return { valid: false, reason: `Token missing required scope "${requiredScope}".` }

  return { valid: true, usedPreviousKey: previousMatch }
}

export function hasTokenScope(record: Pick<ScopedTokenRecord, 'scopes'>, requiredScope: string): boolean {
  if (record.scopes.includes('*'))
    return true
  if (record.scopes.includes(requiredScope))
    return true

  const domain = requiredScope.split(':')[0]
  return Boolean(domain && record.scopes.includes(`${domain}:*`))
}
