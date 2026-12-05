/**
 * Abandoned cart recovery discovery, signed recovery tokens, and dispatch.
 *
 * Identifies stale, non-converted shopping carts within a configurable recovery
 * window (`olderThanMinutes` .. `maxAgeHours`), mints HMAC-SHA256 recovery
 * tokens safe to embed in recovery emails/SMS links, and dispatches them
 * through a caller-supplied `onRecoverable` callback.
 */

import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'
import process from 'node:process'
import { db } from '@stacksjs/database/runtime'
import { formatDate } from '@stacksjs/orm'

export interface RecoverableCart {
  id: number
  customerId: number | null
  email: string | null
  status: string
  totalItems: number
  subtotal: number
  total: number
  currency: string
  updatedAt: string | null
  raw: Record<string, unknown>
}

export interface FindRecoverableCartsOptions {
  /** Cart must have been idle at least this many minutes. Defaults to 60. */
  olderThanMinutes?: number
  /** Cart must not be older than this many hours. Defaults to 72. */
  maxAgeHours?: number
  /** Maximum number of carts to return. Defaults to 100. */
  limit?: number
  /** Require at least one item (`total_items > 0`). Defaults to true. */
  requireItems?: boolean
  /** Reference clock for testing. Defaults to `new Date()`. */
  now?: Date | number
}

export type CartRecoveryTokenVerification =
  | { valid: true, cartId: number, issuedAt: number, expiresAt: number }
  | { valid: false, reason: 'missing-secret' | 'malformed' | 'invalid-signature' | 'expired' }

export interface RecoverableCartDispatchPayload {
  cart: RecoverableCart
  token: string
  expiresAt: number
}

export interface DispatchAbandonedCartRecoveryOptions extends FindRecoverableCartsOptions {
  /** Signing secret (defaults to `CART_RECOVERY_SECRET` or `APP_KEY`). */
  secret?: string
  /** Recovery token lifetime in hours. Defaults to 72. */
  ttlHours?: number
  /** Called once per recoverable cart with its signed token. */
  onRecoverable: (payload: RecoverableCartDispatchPayload) => Promise<void> | void
}

export interface AbandonedCartDispatchResult {
  scanned: number
  dispatched: number
  failed: number
  results: Array<
    | { cartId: number, ok: true, token: string, expiresAt: number }
    | { cartId: number, ok: false, error: string }
  >
}

const DEFAULT_RECOVERY_TTL_HOURS = 72
const NON_RECOVERABLE_STATUSES = new Set(['converted', 'expired', 'completed', 'cancelled'])

function resolveRecoverySecret(secret?: string): string | null {
  const value = secret ?? process.env.CART_RECOVERY_SECRET ?? process.env.APP_KEY ?? ''
  return value.length > 0 ? value : null
}

function signPayload(encoded: string, secret: string): string {
  return createHmac('sha256', secret).update(encoded).digest('base64url')
}

function toNowMs(now?: Date | number): number {
  if (now instanceof Date)
    return now.getTime()
  return typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
}

/**
 * Find shopping carts eligible for abandonment recovery: idle for at least
 * `olderThanMinutes` (default 60) and no older than `maxAgeHours` (default 72),
 * excluding converted/expired carts.
 */
export async function findRecoverableCarts(
  options: FindRecoverableCartsOptions = {},
): Promise<RecoverableCart[]> {
  const olderThanMinutes = options.olderThanMinutes ?? 60
  const maxAgeHours = options.maxAgeHours ?? 72
  const limit = Math.max(1, Math.floor(options.limit ?? 100))
  const requireItems = options.requireItems ?? true

  if (!Number.isFinite(olderThanMinutes) || olderThanMinutes < 0)
    throw new RangeError('olderThanMinutes must be a non-negative number')
  if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0)
    throw new RangeError('maxAgeHours must be a positive number')

  const nowMs = toNowMs(options.now)
  const upperBound = formatDate(new Date(nowMs - olderThanMinutes * 60 * 1000))
  const lowerBound = formatDate(new Date(nowMs - maxAgeHours * 60 * 60 * 1000))

  const rows = await db
    .selectFrom('carts')
    .where('updated_at', '<=', upperBound)
    .where('updated_at', '>=', lowerBound)
    .selectAll()
    .orderBy('updated_at', 'desc')
    .limit(limit * 3)
    .execute() as Record<string, unknown>[]

  const recoverable: RecoverableCart[] = []
  for (const row of rows) {
    const status = String(row.status ?? 'active').toLowerCase()
    if (NON_RECOVERABLE_STATUSES.has(status))
      continue

    const totalItems = Number(row.total_items ?? 0)
    if (requireItems && totalItems <= 0)
      continue

    recoverable.push({
      id: Number(row.id),
      customerId: row.customer_id !== null && row.customer_id !== undefined ? Number(row.customer_id) : null,
      email: typeof row.email === 'string' && row.email.trim() ? row.email.trim() : null,
      status,
      totalItems,
      subtotal: Number(row.subtotal ?? 0),
      total: Number(row.total ?? 0),
      currency: typeof row.currency === 'string' && row.currency ? row.currency : 'USD',
      updatedAt: row.updated_at != null ? String(row.updated_at) : null,
      raw: row,
    })

    if (recoverable.length >= limit)
      break
  }

  return recoverable
}

/**
 * Create an HMAC-SHA256 signed recovery token for a cart ID.
 */
export function createCartRecoveryToken(
  cartId: number,
  secret?: string,
  ttlHours: number = DEFAULT_RECOVERY_TTL_HOURS,
  now: Date | number = Date.now(),
): string {
  const key = resolveRecoverySecret(secret)
  if (!key)
    throw new Error('Cart recovery signing secret is required (pass secret or set CART_RECOVERY_SECRET / APP_KEY)')

  if (!Number.isSafeInteger(cartId) || cartId <= 0)
    throw new RangeError('cartId must be a positive integer')

  if (!Number.isFinite(ttlHours) || ttlHours <= 0)
    throw new RangeError('ttlHours must be a positive number')

  const iat = toNowMs(now)
  const exp = Math.floor(iat + ttlHours * 60 * 60 * 1000)

  const encoded = Buffer.from(JSON.stringify({ cartId, iat, exp }), 'utf8').toString('base64url')
  const signature = signPayload(encoded, key)
  return `${encoded}.${signature}`
}

/**
 * Verify an HMAC-SHA256 signed cart recovery token using constant-time
 * signature comparison and expiration validation.
 */
export function verifyCartRecoveryToken(
  token: string,
  secret?: string,
  now: Date | number = Date.now(),
): CartRecoveryTokenVerification {
  const key = resolveRecoverySecret(secret)
  if (!key)
    return { valid: false, reason: 'missing-secret' }

  if (!token || typeof token !== 'string')
    return { valid: false, reason: 'malformed' }

  const parts = token.split('.')
  if (parts.length !== 2 || !parts[0] || !parts[1])
    return { valid: false, reason: 'malformed' }

  const [encoded, providedSig] = parts
  const expectedSig = signPayload(encoded, key)
  const providedBuf = Buffer.from(providedSig, 'utf8')
  const expectedBuf = Buffer.from(expectedSig, 'utf8')

  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf))
    return { valid: false, reason: 'invalid-signature' }

  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  }
  catch {
    return { valid: false, reason: 'malformed' }
  }

  if (!parsed || typeof parsed !== 'object')
    return { valid: false, reason: 'malformed' }

  const { cartId, iat, exp } = parsed as Record<string, unknown>
  if (typeof cartId !== 'number' || !Number.isSafeInteger(cartId) || cartId <= 0
    || typeof iat !== 'number' || !Number.isFinite(iat)
    || typeof exp !== 'number' || !Number.isFinite(exp)) {
    return { valid: false, reason: 'malformed' }
  }

  const nowMs = toNowMs(now)
  if (nowMs > exp)
    return { valid: false, reason: 'expired' }

  return {
    valid: true,
    cartId,
    issuedAt: iat,
    expiresAt: exp,
  }
}

/**
 * Find recoverable abandoned carts, mint a signed recovery token for each,
 * and invoke `onRecoverable`. Per-cart errors are captured rather than
 * aborting the remaining batch.
 */
export async function dispatchAbandonedCartRecovery(
  options: DispatchAbandonedCartRecoveryOptions,
): Promise<AbandonedCartDispatchResult> {
  const ttlHours = options.ttlHours ?? DEFAULT_RECOVERY_TTL_HOURS
  const nowMs = toNowMs(options.now)
  const carts = await findRecoverableCarts({
    olderThanMinutes: options.olderThanMinutes,
    maxAgeHours: options.maxAgeHours,
    limit: options.limit,
    requireItems: options.requireItems,
    now: nowMs,
  })

  const results: AbandonedCartDispatchResult['results'] = []
  let dispatched = 0
  let failed = 0

  for (const cart of carts) {
    try {
      const token = createCartRecoveryToken(cart.id, options.secret, ttlHours, nowMs)
      const expiresAt = Math.floor(nowMs + ttlHours * 60 * 60 * 1000)
      await options.onRecoverable({ cart, token, expiresAt })
      dispatched += 1
      results.push({ cartId: cart.id, ok: true, token, expiresAt })
    }
    catch (error) {
      failed += 1
      results.push({
        cartId: cart.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return {
    scanned: carts.length,
    dispatched,
    failed,
    results,
  }
}
