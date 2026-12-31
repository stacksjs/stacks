import type Stripe from 'stripe'
import { stripe } from '../drivers/stripe'
import { freshIdempotencyKey } from '../idempotency'

export type ProrationBehavior = 'create_prorations' | 'none' | 'always_invoice'

export interface QuantityUpdateOptions {
  proration?: ProrationBehavior
  noProrate?: boolean
  priceId?: string
  idempotencyKey?: string
}

export interface PriceModificationOptions {
  proration?: ProrationBehavior
  noProrate?: boolean
  idempotencyKey?: string
}

export interface CouponApplyOptions {
  idempotencyKey?: string
}

export type SwapPriceInput = string | { price: string, quantity?: number }

function resolveProration(options?: { proration?: ProrationBehavior, noProrate?: boolean }): ProrationBehavior {
  if (options?.noProrate) return 'none'

  return options?.proration ?? 'create_prorations'
}

function isMeteredItem(item: Stripe.SubscriptionItem): boolean {
  return item.price?.recurring?.usage_type === 'metered'
}

function resolveTargetItem(subscription: Stripe.Subscription, priceId?: string): Stripe.SubscriptionItem {
  const items = subscription.items?.data ?? []
  if (items.length === 0) {
    throw new Error(`[payments] Subscription ${subscription.id} has no subscription items`)
  }

  if (priceId) {
    const matched = items.find(item => item.price?.id === priceId)
    if (!matched) {
      throw new Error(`[payments] Subscription ${subscription.id} does not contain price "${priceId}"`)
    }

    return matched
  }

  return items.find(item => !isMeteredItem(item)) ?? items[0]!
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`[payments] ${label} must be a positive integer, got ${value}`)
  }
}

/**
 * Set a subscription's seat quantity to an exact positive integer.
 */
export async function updateQuantity(
  subId: string,
  quantity: number,
  options: QuantityUpdateOptions = {},
): Promise<Stripe.Subscription> {
  assertPositiveInteger(quantity, 'quantity')
  const subscription = await stripe.subscriptions.retrieve(subId)
  const item = resolveTargetItem(subscription, options.priceId)
  const proration = resolveProration(options)

  return stripe.subscriptions.update(
    subId,
    {
      items: [{ id: item.id, quantity }],
      proration_behavior: proration,
    },
    {
      idempotencyKey: options.idempotencyKey ?? freshIdempotencyKey('subscription.update_quantity', subId, item.id, quantity),
    },
  )
}

/**
 * Increment a subscription's seat quantity by `count` (defaults to 1).
 */
export async function incrementQuantity(
  subId: string,
  count = 1,
  options: QuantityUpdateOptions = {},
): Promise<Stripe.Subscription> {
  assertPositiveInteger(count, 'increment count')
  const subscription = await stripe.subscriptions.retrieve(subId)
  const item = resolveTargetItem(subscription, options.priceId)
  const nextQuantity = (item.quantity ?? 1) + count
  const proration = resolveProration(options)

  return stripe.subscriptions.update(
    subId,
    {
      items: [{ id: item.id, quantity: nextQuantity }],
      proration_behavior: proration,
    },
    {
      idempotencyKey: options.idempotencyKey ?? freshIdempotencyKey('subscription.increment_quantity', subId, item.id, nextQuantity),
    },
  )
}

/**
 * Decrement a subscription's seat quantity by `count` (defaults to 1).
 * Refuses to decrement below 1 seat.
 */
export async function decrementQuantity(
  subId: string,
  count = 1,
  options: QuantityUpdateOptions = {},
): Promise<Stripe.Subscription> {
  assertPositiveInteger(count, 'decrement count')
  const subscription = await stripe.subscriptions.retrieve(subId)
  const item = resolveTargetItem(subscription, options.priceId)
  const current = item.quantity ?? 1
  const nextQuantity = current - count

  if (nextQuantity < 1) {
    throw new Error(`[payments] Cannot decrement subscription ${subId} quantity below 1 (current: ${current}, decrement: ${count})`)
  }

  const proration = resolveProration(options)

  return stripe.subscriptions.update(
    subId,
    {
      items: [{ id: item.id, quantity: nextQuantity }],
      proration_behavior: proration,
    },
    {
      idempotencyKey: options.idempotencyKey ?? freshIdempotencyKey('subscription.decrement_quantity', subId, item.id, nextQuantity),
    },
  )
}

/**
 * Increment a subscription's seat quantity and immediately invoice the customer
 * (`proration_behavior: 'always_invoice'`).
 */
export async function incrementAndInvoice(
  subId: string,
  count = 1,
  options: QuantityUpdateOptions = {},
): Promise<Stripe.Subscription> {
  return incrementQuantity(subId, count, {
    ...options,
    noProrate: false,
    proration: 'always_invoice',
  })
}

/**
 * Apply a Stripe coupon to an active subscription.
 */
export async function applyCoupon(
  subId: string,
  couponId: string,
  options: CouponApplyOptions = {},
): Promise<Stripe.Subscription> {
  if (!couponId || !couponId.trim()) {
    throw new TypeError('[payments] couponId is required')
  }

  return stripe.subscriptions.update(
    subId,
    { discounts: [{ coupon: couponId }] },
    {
      idempotencyKey: options.idempotencyKey ?? freshIdempotencyKey('subscription.apply_coupon', subId, couponId),
    },
  )
}

/**
 * Apply a Stripe promotion code (`promo_...`) to an active subscription.
 */
export async function applyPromotionCode(
  subId: string,
  promoCodeId: string,
  options: CouponApplyOptions = {},
): Promise<Stripe.Subscription> {
  if (!promoCodeId || !promoCodeId.trim()) {
    throw new TypeError('[payments] promoCodeId is required')
  }

  return stripe.subscriptions.update(
    subId,
    { discounts: [{ promotion_code: promoCodeId }] },
    {
      idempotencyKey: options.idempotencyKey ?? freshIdempotencyKey('subscription.apply_promo_code', subId, promoCodeId),
    },
  )
}

/**
 * Remove any active coupon / discount from a subscription.
 */
export async function removeCoupon(
  subId: string,
  options: CouponApplyOptions = {},
): Promise<Stripe.Subscription> {
  return stripe.subscriptions.update(
    subId,
    { discounts: [] },
    {
      idempotencyKey: options.idempotencyKey ?? freshIdempotencyKey('subscription.remove_coupon', subId),
    },
  )
}

/**
 * Add a price item to an existing subscription (or increment its quantity if
 * already attached).
 */
export async function addPrice(
  subId: string,
  priceId: string,
  quantity = 1,
  options: PriceModificationOptions = {},
): Promise<Stripe.Subscription> {
  if (!priceId || !priceId.trim()) {
    throw new TypeError('[payments] priceId is required')
  }

  assertPositiveInteger(quantity, 'quantity')
  const subscription = await stripe.subscriptions.retrieve(subId)
  const existing = (subscription.items?.data ?? []).find(item => item.price?.id === priceId)
  const proration = resolveProration(options)

  const items: Stripe.SubscriptionUpdateParams.Item[] = existing
    ? [{ id: existing.id, quantity: (existing.quantity ?? 1) + quantity }]
    : [{ price: priceId, quantity }]

  return stripe.subscriptions.update(
    subId,
    {
      items,
      proration_behavior: proration,
    },
    {
      idempotencyKey: options.idempotencyKey ?? freshIdempotencyKey('subscription.add_price', subId, priceId, quantity),
    },
  )
}

/**
 * Remove a price item from an existing multi-price subscription.
 * Refuses to remove the sole remaining item on a subscription.
 */
export async function removePrice(
  subId: string,
  priceId: string,
  options: PriceModificationOptions = {},
): Promise<Stripe.Subscription> {
  const subscription = await stripe.subscriptions.retrieve(subId)
  const currentItems = subscription.items?.data ?? []
  const target = currentItems.find(item => item.price?.id === priceId)

  if (!target) {
    throw new Error(`[payments] Subscription ${subId} does not contain price "${priceId}"`)
  }

  if (currentItems.length <= 1) {
    throw new Error(`[payments] Cannot remove the last remaining price from subscription ${subId}; cancel the subscription instead`)
  }

  const proration = resolveProration(options)

  return stripe.subscriptions.update(
    subId,
    {
      items: [{ id: target.id, deleted: true }],
      proration_behavior: proration,
    },
    {
      idempotencyKey: options.idempotencyKey ?? freshIdempotencyKey('subscription.remove_price', subId, priceId),
    },
  )
}

/**
 * Replace a subscription's active prices with a new set of prices
 * (preserving existing subscription item IDs for prices that remain).
 */
export async function swapPrices(
  subId: string,
  prices: SwapPriceInput[],
  options: PriceModificationOptions = {},
): Promise<Stripe.Subscription> {
  if (!Array.isArray(prices) || prices.length === 0) {
    throw new TypeError('[payments] swapPrices requires at least one target price')
  }

  // A price given without a quantity keeps the item's own: a string target
  // used to become quantity 1, so a swap that kept a 12-seat item dropped it
  // to 1 seat, and sent a quantity Stripe refuses on a metered price.
  const normalizedTargets: Array<{ price: string, quantity: number | undefined }> = prices.map((entry) => {
    if (typeof entry === 'string') {
      return { price: entry, quantity: undefined }
    }

    if (entry.quantity !== undefined) {
      assertPositiveInteger(entry.quantity, `quantity for ${entry.price}`)
    }

    return { price: entry.price, quantity: entry.quantity }
  })

  const subscription = await stripe.subscriptions.retrieve(subId)
  const currentItems = subscription.items?.data ?? []
  const remainingTargets = new Map(normalizedTargets.map(t => [t.price, t]))
  const updateItems: Stripe.SubscriptionUpdateParams.Item[] = []

  for (const item of currentItems) {
    const existingPriceId = item.price?.id

    if (existingPriceId && remainingTargets.has(existingPriceId)) {
      const target = remainingTargets.get(existingPriceId)!
      if (isMeteredItem(item))
        updateItems.push({ id: item.id, price: target.price })
      else
        updateItems.push({ id: item.id, price: target.price, quantity: target.quantity ?? item.quantity ?? 1 })
      remainingTargets.delete(existingPriceId)
    }
    else {
      updateItems.push({ id: item.id, deleted: true })
    }
  }

  // A new price with no quantity is left to Stripe: 1 for a licensed price,
  // none for a metered one, which takes no quantity at all.
  for (const target of remainingTargets.values()) {
    updateItems.push(target.quantity === undefined ? { price: target.price } : { price: target.price, quantity: target.quantity })
  }

  const proration = resolveProration(options)

  return stripe.subscriptions.update(
    subId,
    {
      items: updateItems,
      proration_behavior: proration,
    },
    {
      idempotencyKey: options.idempotencyKey ?? freshIdempotencyKey('subscription.swap_prices', subId, normalizedTargets.map(t => t.price).join(',')),
    },
  )
}
