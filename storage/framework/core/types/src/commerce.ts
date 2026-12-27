import type { AuctionOptions } from './auction'

export interface CommerceLoyaltyOptions {
  enabled?: boolean
  defaultTargetStamps?: number
  defaultRewardPercent?: number
  defaultRewardCents?: number
  maxTargetStamps?: number
  maxDiscountCapCents?: number
  stampExpiryDays?: number
  allowStackingWithPromos?: boolean
}

export interface CommerceSurplusOptions {
  enabled?: boolean
  minDiscountPercent?: number
  minOriginalPriceCents?: number
  minRescuePriceCents?: number
  maxQuantityPerReservation?: number
  defaultPickupStart?: string
  defaultPickupEnd?: string
}

export interface CommerceReferralOptions {
  enabled?: boolean
  consumerRewardCents?: Record<string, number>
  consumerMinOrderCents?: number
  merchantBonusCents?: Record<string, number>
  merchantMinFirstOrderCents?: number
}

export interface CommerceTrustSealOptions {
  enabled?: boolean
  minFiveStarReviews?: number
  minRatingAverage?: number
  minRatingCount?: number
  requireVerifiedOrLocal?: boolean
}

/**
 * **Commerce Options**
 *
 * Top-level feature gate plus storefront defaults. The commerce bundle
 * (Order / Cart / Product / Customer / Coupon / GiftCard / Shipping models +
 * storefront API) stays inert at boot when `enabled` is `false`.
 */
export interface CommerceOptions {
  enabled?: boolean
  /** Optional deploy-target gate, e.g. `['production']`. */
  env?: string[]
  /** Default storefront currency (ISO 4217), e.g. `'USD'`. */
  currency?: string
  /**
   * Storefront tax, as a percentage (`9.5` is 9.5%), charged when no active
   * `tax_rates` row is marked default. 0 charges none.
   */
  defaultTaxRate?: number
  /**
   * Days a cart is kept after it was last touched. Older ones are deleted
   * nightly, with their lines and whatever their status. `false` keeps every
   * cart.
   * @default 90
   */
  cartRetentionDays?: number | false
  /**
   * Look every hour for carts left idle for more than an hour, and emit
   * `commerce:cart.abandoned` with a signed recovery token, for a listener of
   * yours to win the shopper back. Each cart is emitted once, and again only
   * after the shopper changed it and left again, or a listener failed.
   * @default false
   */
  cartRecovery?: boolean
  /**
   * Benefit auctions: lots, proxy bidding, anti-sniping, pledges and
   * settlement. Part of commerce because everything downstream of the hammer -
   * what sold, for how much, who owes it - is ordinary commerce.
   */
  auction?: AuctionOptions
  /** Merchant punch cards, stamp expiry, and percentage/fixed loyalty rewards. */
  loyalty?: CommerceLoyaltyOptions
  /** Surplus rescue bags ("Too Good To Go" / food-waste rescue settings). */
  surplus?: CommerceSurplusOptions
  /** Consumer and B2B merchant-to-merchant referral reward policies. */
  referrals?: CommerceReferralOptions
  /** Configurable local trust seals ("Recommended by locals"). */
  trustSeals?: CommerceTrustSealOptions
}

export type CommerceConfig = Partial<CommerceOptions>
