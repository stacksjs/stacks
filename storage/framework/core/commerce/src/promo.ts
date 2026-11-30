/**
 * Promo code normalization and pure eligibility evaluation.
 *
 * Keeps code sanitization, window checks, usage caps, and minimum-order rules
 * in one framework primitive while letting each application localize rejection
 * messages for its own buyers.
 */
import type { MarketplaceDiscount } from './marketplace-pricing'

export interface PromoCodeRecord {
  id: number | string
  code: string
  is_active?: number | boolean | null
  status?: string | null
  start_date?: string | number | Date | null
  end_date?: string | number | Date | null
  usage_limit?: number | null
  usage_count?: number | null
  min_order_amount?: number | null
  discount_type?: string | null
  discount_value?: number | null
  max_discount_amount?: number | null
}

export type PromoRejectionReason = 'unknown' | 'expired' | 'used_up' | 'below_minimum'

export type PromoEvaluation =
  | {
    ok: true
    couponId: number
    code: string
    discount: MarketplaceDiscount
  }
  | {
    ok: false
    reason: PromoRejectionReason
    minimumCents?: number
  }

/** Normalize user-entered promo codes to trimmed, uppercase ASCII tokens (max 40 chars). */
export function normalizePromoCode(value: unknown): string {
  return typeof value === 'string'
    ? value.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 40)
    : ''
}

/** Validate a coupon record against an order subtotal and current timestamp. */
export function evaluatePromoEligibility(
  coupon: PromoCodeRecord | null | undefined,
  subtotalCents: number,
  now: Date = new Date(),
): PromoEvaluation {
  if (!coupon || (coupon.is_active !== true && Number(coupon.is_active) !== 1) || coupon.status === 'Expired')
    return { ok: false, reason: 'unknown' }

  const starts = coupon.start_date ? Date.parse(String(coupon.start_date)) : Number.NaN
  const ends = coupon.end_date ? Date.parse(String(coupon.end_date)) : Number.NaN
  if ((Number.isFinite(starts) && now.valueOf() < starts) || (Number.isFinite(ends) && now.valueOf() > ends))
    return { ok: false, reason: 'expired' }

  const limit = Number(coupon.usage_limit ?? 0)
  if (limit > 0 && Number(coupon.usage_count ?? 0) >= limit)
    return { ok: false, reason: 'used_up' }

  const minimum = Number(coupon.min_order_amount ?? 0)
  if (minimum > 0 && subtotalCents < minimum)
    return { ok: false, reason: 'below_minimum', minimumCents: minimum }

  const type = coupon.discount_type === 'percentage' ? 'percentage' : 'fixed_amount'
  const value = Number(coupon.discount_value ?? 0)
  if (!(value > 0))
    return { ok: false, reason: 'unknown' }

  return {
    ok: true,
    couponId: Number(coupon.id),
    code: String(coupon.code),
    discount: {
      type,
      value,
      maxCents: coupon.max_discount_amount == null ? null : Number(coupon.max_discount_amount),
    },
  }
}
