/**
 * Promo code normalization and pure eligibility evaluation.
 *
 * Keeps code sanitization, window checks, usage caps, and minimum-order rules
 * in one framework primitive while letting each application localize rejection
 * messages for its own buyers.
 */
import { addDays, isCalendarDate } from '@stacksjs/datetime/calendar'
import { zonedTimeToUtc } from '@stacksjs/datetime/zone'
import type { MarketplaceDiscount } from './marketplace-pricing'

// eslint-disable-next-line ts/no-empty-object-type
export type PromoDiscountType = 'percentage' | 'fixed_amount' | (string & {})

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
  discount_type?: PromoDiscountType | null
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
    reason?: undefined
    minimumCents?: undefined
  }
  | {
    ok: false
    reason: 'below_minimum'
    minimumCents: number
    couponId?: undefined
    code?: undefined
    discount?: undefined
  }
  | {
    ok: false
    reason: Exclude<PromoRejectionReason, 'below_minimum'>
    minimumCents?: undefined
    couponId?: undefined
    code?: undefined
    discount?: undefined
  }

/** Normalize user-entered promo codes to trimmed, uppercase ASCII tokens (max 40 chars). */
export function normalizePromoCode(value: unknown): string {
  return typeof value === 'string'
    ? value.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 40)
    : ''
}

function parsePromoBoundary(value: string | number | Date | null | undefined, bound: 'start' | 'end', timeZone: string): number {
  if (value == null || value === '')
    return Number.NaN
  if (value instanceof Date)
    return value.getTime()
  if (typeof value === 'number')
    return Number.isFinite(value) ? (Math.abs(value) < 1e12 ? value * 1000 : value) : Number.NaN

  const text = String(value).trim()
  if (!text)
    return Number.NaN

  if (/^\d+$/.test(text)) {
    const n = Number(text)
    return Math.abs(n) < 1e12 ? n * 1000 : n
  }
  // An impossible date must never turn into an unbounded promotion.
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    if (!isCalendarDate(text))
      return bound === 'start' ? Number.MAX_SAFE_INTEGER : Number.MIN_SAFE_INTEGER

    return bound === 'start' ? zonedTimeToUtc(text, timeZone).valueOf() : zonedTimeToUtc(addDays(text, 1), timeZone).valueOf() - 1
  }
  // SQL space-separated timestamps (`YYYY-MM-DD HH:MM:SS`) are UTC, never local server TZ.
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(text))
    return Date.parse(`${text.replace(' ', 'T')}Z`)
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(text))
    return Date.parse(`${text}Z`)

  return Date.parse(text)
}

/** Validate a coupon record against an order subtotal and current timestamp. */
export function evaluatePromoEligibility(
  coupon: PromoCodeRecord | null | undefined,
  subtotalCents: number,
  now: Date = new Date(),
  timeZone = 'UTC',
): PromoEvaluation {
  if (!coupon || (coupon.is_active !== true && Number(coupon.is_active) !== 1) || coupon.status === 'Expired')
    return { ok: false, reason: 'unknown' }

  const starts = parsePromoBoundary(coupon.start_date, 'start', timeZone)
  const ends = parsePromoBoundary(coupon.end_date, 'end', timeZone)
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
