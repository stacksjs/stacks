import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'
import process from 'node:process'

export type PreviewEntityType = 'page' | 'post'

export interface PreviewTokenInput {
  entityType: PreviewEntityType
  id: number
  slug?: string
  siteId?: number
  /** Expiration timestamp (epoch ms or Date). Defaults to 1 hour from now. */
  expiresAt?: number | Date
}

export interface PreviewTokenPayload {
  entityType: PreviewEntityType
  id: number
  slug?: string
  siteId?: number
  /** Expiration timestamp in epoch milliseconds. */
  exp: number
  /** Issued-at timestamp in epoch milliseconds. */
  iat: number
}

export type PreviewTokenFailureReason = 'missing-secret' | 'malformed' | 'invalid-signature' | 'expired'

export type PreviewTokenVerificationResult =
  | { valid: true, payload: PreviewTokenPayload, reason?: undefined }
  | { valid: false, reason: PreviewTokenFailureReason, payload?: undefined }

const DEFAULT_PREVIEW_TTL_MS = 60 * 60 * 1000 // 1 hour

function resolvePreviewSecret(secret?: string): string | null {
  const candidate = secret ?? process.env.CMS_PREVIEW_SECRET ?? process.env.APP_KEY ?? ''
  return candidate.length > 0 ? candidate : null
}

function signData(data: string, secret: string): string {
  return createHmac('sha256', secret).update(data).digest('base64url')
}

/**
 * Create an HMAC-SHA256 signed draft/scheduled preview token suitable for
 * `?preview=<token>` URLs.
 */
export function signPreviewToken(input: PreviewTokenInput, secret?: string): string {
  const key = resolvePreviewSecret(secret)
  if (!key)
    throw new Error('Preview signing secret is required (pass secret or set CMS_PREVIEW_SECRET / APP_KEY)')

  if (input.entityType !== 'page' && input.entityType !== 'post')
    throw new Error(`Invalid preview entityType: ${String(input.entityType)}`)

  if (!Number.isSafeInteger(input.id) || input.id <= 0)
    throw new RangeError('Preview token entity id must be a positive integer')

  const nowMs = Date.now()
  const expMs = input.expiresAt instanceof Date
    ? input.expiresAt.getTime()
    : typeof input.expiresAt === 'number'
      ? input.expiresAt
      : nowMs + DEFAULT_PREVIEW_TTL_MS

  if (!Number.isFinite(expMs))
    throw new RangeError('Preview token expiresAt must be a valid date or timestamp')

  const payload: PreviewTokenPayload = {
    entityType: input.entityType,
    id: input.id,
    ...(input.slug !== undefined && { slug: input.slug }),
    ...(input.siteId !== undefined && { siteId: input.siteId }),
    iat: nowMs,
    exp: Math.floor(expMs),
  }

  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signature = signData(encoded, key)
  return `${encoded}.${signature}`
}

/**
 * Verify an HMAC-SHA256 signed preview token using constant-time comparison
 * and check expiration.
 */
export function verifyPreviewToken(
  token: string,
  secret?: string,
  now: number | Date = Date.now(),
): PreviewTokenVerificationResult {
  const key = resolvePreviewSecret(secret)
  if (!key)
    return { valid: false, reason: 'missing-secret' }

  if (!token || typeof token !== 'string')
    return { valid: false, reason: 'malformed' }

  const parts = token.split('.')
  if (parts.length !== 2 || !parts[0] || !parts[1])
    return { valid: false, reason: 'malformed' }

  const [encoded, providedSig] = parts
  const expectedSig = signData(encoded, key)

  const providedBuf = Buffer.from(providedSig, 'utf8')
  const expectedBuf = Buffer.from(expectedSig, 'utf8')
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf))
    return { valid: false, reason: 'invalid-signature' }

  let parsed: unknown

  try {
    const json = Buffer.from(encoded, 'base64url').toString('utf8')
    parsed = JSON.parse(json)
  }
  catch {
    return { valid: false, reason: 'malformed' }
  }

  if (!parsed || typeof parsed !== 'object')
    return { valid: false, reason: 'malformed' }

  const candidate = parsed as Record<string, unknown>
  const entityType = candidate.entityType
  const id = candidate.id
  const exp = candidate.exp
  const iat = candidate.iat

  if ((entityType !== 'page' && entityType !== 'post')
    || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0
    || typeof exp !== 'number' || !Number.isFinite(exp)
    || typeof iat !== 'number' || !Number.isFinite(iat)) {
    return { valid: false, reason: 'malformed' }
  }

  const nowMs = now instanceof Date ? now.getTime() : now
  if (nowMs > exp)
    return { valid: false, reason: 'expired' }

  const payload: PreviewTokenPayload = {
    entityType,
    id,
    ...(typeof candidate.slug === 'string' && { slug: candidate.slug }),
    ...(typeof candidate.siteId === 'number' && Number.isSafeInteger(candidate.siteId) && { siteId: candidate.siteId }),
    iat,
    exp,
  }

  return { valid: true, payload }
}
