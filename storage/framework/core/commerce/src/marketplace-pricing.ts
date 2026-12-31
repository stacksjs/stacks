/**
 * Multi-party marketplace and local-delivery order pricing and ledger splits.
 *
 * Computes customer totals, inclusive/exclusive taxes, promo discounts,
 * distance-based and priority delivery fees, kitchen/courier tips, and
 * cent-conserving multi-party revenue splits from one canonical calculation.
 */

export interface PricedModifier {
  modifierId: number
  groupName: string
  name: string
  priceDeltaCents: number
  quantity: number
}

export interface PricedLine {
  productId: number
  name: string
  unitPriceCents: number
  quantity: number
  modifiers: PricedModifier[]
}

/** What a promo code takes off the order subtotal (`value` is percent or minor units). */
export interface MarketplaceDiscount {
  type: 'percentage' | 'fixed_amount'
  value: number
  /** Maximum amount a percentage discount may deduct, in minor units. */
  maxCents?: number | null
}

export interface DeliveryFeeSchedule {
  /** Base delivery fee in minor units. */
  baseCents: number
  /** Per-kilometre rate in minor units. */
  perKmCents: number
  /** Cap on the distance-based portion of the delivery fee, in minor units. */
  maxCents: number
  /** Flat surcharge for dedicated priority delivery, in minor units. */
  priorityFeeCents: number
}

export const DEFAULT_DELIVERY_FEE_SCHEDULE: DeliveryFeeSchedule = {
  baseCents: 299,
  perKmCents: 85,
  maxCents: 1200,
  priorityFeeCents: 299,
}

export const DEFAULT_PRIORITY_FEE_CENTS: number = DEFAULT_DELIVERY_FEE_SCHEDULE.priorityFeeCents

export interface MarketplacePricingInput {
  lines: PricedLine[]
  /** 'delivery' | 'pickup' | 'dine_in'. Only 'delivery' carries a delivery fee. */
  fulfilment: string
  /** Straight-line metres from the merchant to the buyer, for delivery. */
  distanceMeters?: number
  /** Market tax rate percentage (e.g. 9.5 or 19). */
  taxRatePercent: number
  /** Whether menu/catalog prices already include tax ('inclusive') or add it ('exclusive'). */
  taxMode: 'inclusive' | 'exclusive'
  /** Percent of discounted subtotal retained as platform service fee. */
  platformFeePercent: number
  /** Courier tip in minor units. Never taxed. */
  tipCents?: number
  /** When true, the merchant's own delivery team receives the delivery fee and courier tip. */
  merchantDelivery?: boolean
  /** 'priority' sends a courier with this order alone. Only read for delivery. */
  deliverySpeed?: 'standard' | 'priority'
  /** Store/kitchen tip in minor units. Never taxed, kept in full by the merchant. */
  storeTipCents?: number
  /** Validated promo code discount applied to the subtotal. */
  discount?: MarketplaceDiscount | null
  /** Minimum subtotal in minor units required for delivery. */
  minimumOrderCents?: number
  /** Optional override for base/per-km/cap/priority delivery fee schedule. */
  deliverySchedule?: Partial<DeliveryFeeSchedule>
}

export interface MarketplacePricing {
  subtotalCents: number
  discountCents: number
  undiscountedTotalCents: number
  storeTipCents: number
  taxCents: number
  taxMode: 'inclusive' | 'exclusive'
  deliveryFeeCents: number
  distanceFeeCents: number
  priorityFeeCents: number
  serviceFeeCents: number
  tipCents: number
  totalCents: number
  merchantDelivery: boolean
  split: {
    businessCents: number
    courierCents: number
    platformCents: number
  }
  belowMinimum: boolean
}

export interface OrderLedgerShare {
  partyType: 'business' | 'courier' | 'platform' | 'tax'
  kind: 'order_revenue' | 'service_fee' | 'delivery_fee' | 'tip' | 'tax_collected' | 'tax_withheld'
  key: 'food_and_drink' | 'service_fee' | 'kitchen_tip' | 'delivery' | 'tip' | 'party_tax' | 'tax_inside' | 'platform_tax_inside' | 'delivery_tax_inside'
  cents: number
}

/** One line total in minor units, including all selected modifiers. */
export function marketplaceLineTotalCents(line: PricedLine): number {
  if (!Number.isSafeInteger(line.quantity) || line.quantity < 1)
    throw new RangeError(`Invalid line quantity for "${line.name}": expected safe integer >= 1`)
  if (!Number.isSafeInteger(line.unitPriceCents) || line.unitPriceCents < 0)
    throw new RangeError(`Invalid unitPriceCents for "${line.name}": expected safe integer >= 0`)

  let modifiersSum = 0

  for (const modifier of line.modifiers ?? []) {
    if (!Number.isSafeInteger(modifier.quantity) || modifier.quantity < 0)
      throw new RangeError(`Invalid modifier quantity for "${modifier.name}": expected safe integer >= 0`)
    if (!Number.isSafeInteger(modifier.priceDeltaCents))
      throw new RangeError(`Invalid modifier priceDeltaCents for "${modifier.name}": expected safe integer`)

    const delta = modifier.priceDeltaCents * modifier.quantity
    if (!Number.isSafeInteger(delta) || !Number.isSafeInteger(modifiersSum + delta))
      throw new RangeError(`Modifier total overflow for "${line.name}"`)

    modifiersSum += delta
  }

  const effectiveUnitPrice = line.unitPriceCents + modifiersSum
  if (!Number.isSafeInteger(effectiveUnitPrice) || effectiveUnitPrice < 0)
    throw new RangeError(`Effective unit price for "${line.name}" cannot be negative (${effectiveUnitPrice})`)

  const lineTotal = effectiveUnitPrice * line.quantity
  if (!Number.isSafeInteger(lineTotal))
    throw new RangeError(`Line total overflow for "${line.name}"`)

  return lineTotal
}

/**
 * Discount deducted from a subtotal in minor units.
 *
 * Percentages round down and never exceed the subtotal or optional `maxCents`.
 */
export function calculatePromoDiscount(subtotalCents: number, discount?: MarketplaceDiscount | null): number {
  if (!discount || !Number.isFinite(discount.value) || !(discount.value > 0) || !Number.isFinite(subtotalCents) || subtotalCents <= 0)
    return 0

  const raw = discount.type === 'percentage'
    ? Math.floor((subtotalCents * Math.min(100, discount.value)) / 100)
    : Math.round(discount.value)
  const capped = discount.type === 'percentage' && discount.maxCents && Number.isFinite(discount.maxCents) && discount.maxCents > 0
    ? Math.min(raw, discount.maxCents)
    : raw

  return Math.max(0, Math.min(subtotalCents, capped))
}

/** Distance-based, capped delivery fee in minor units. */
export function calculateDistanceDeliveryFee(
  distanceMeters: number,
  schedule: Partial<DeliveryFeeSchedule> = {},
): number {
  const baseCents = schedule.baseCents ?? DEFAULT_DELIVERY_FEE_SCHEDULE.baseCents
  const perKmCents = schedule.perKmCents ?? DEFAULT_DELIVERY_FEE_SCHEDULE.perKmCents
  const maxCents = schedule.maxCents ?? DEFAULT_DELIVERY_FEE_SCHEDULE.maxCents

  const km = Number.isFinite(distanceMeters) ? Math.max(0, distanceMeters) / 1000 : 0
  const raw = baseCents + Math.round(km * perKmCents)

  return Math.min(raw, maxCents)
}

/** Estimate a handoff before checkout. Unknown distance cannot establish a fee. */
export function estimateHandoff(
  prepMinutes: number,
  mode: 'pickup' | 'delivery',
  distanceMeters: number | null,
  options: { minimumMinutes?: number, minutesPerKm?: number, fallbackMinutes?: number, schedule?: Partial<DeliveryFeeSchedule> } = {},
): { minutes: number, feeCents: number | null } {
  if (mode === 'pickup')
    return { minutes: prepMinutes, feeCents: 0 }
  if (distanceMeters === null || !Number.isFinite(distanceMeters) || distanceMeters < 0)
    return { minutes: prepMinutes + (options.fallbackMinutes ?? 12), feeCents: null }
  const travel = Math.max(options.minimumMinutes ?? 6, Math.round(distanceMeters / 1000 * (options.minutesPerKm ?? 3.5)))
  return { minutes: prepMinutes + travel, feeCents: calculateDistanceDeliveryFee(distanceMeters, options.schedule) }
}

/** Price a multi-party marketplace order and compute exact revenue splits. */
export function priceMarketplaceOrder(input: MarketplacePricingInput): MarketplacePricing {
  const schedule: DeliveryFeeSchedule = {
    ...DEFAULT_DELIVERY_FEE_SCHEDULE,
    ...input.deliverySchedule,
  }

  const subtotalCents = input.lines.reduce((sum, line) => {
    const next = sum + marketplaceLineTotalCents(line)
    if (!Number.isSafeInteger(next))
      throw new RangeError('Order subtotal exceeds safe integer range')

    return next
  }, 0)

  const delivered = input.fulfilment === 'delivery'
  const rideCents = delivered ? calculateDistanceDeliveryFee(input.distanceMeters ?? 0, schedule) : 0
  const priorityFeeCents = delivered && input.deliverySpeed === 'priority' ? schedule.priorityFeeCents : 0

  const deliveryFeeCents = rideCents + priorityFeeCents
  const distanceFeeCents = Math.max(0, rideCents - schedule.baseCents)

  const discountCents = calculatePromoDiscount(subtotalCents, input.discount)
  const netSubtotalCents = subtotalCents - discountCents

  const safePlatformFeePercent = Number.isFinite(input.platformFeePercent) ? Math.max(0, input.platformFeePercent) : 0
  const safeTaxRatePercent = Number.isFinite(input.taxRatePercent) ? Math.max(0, input.taxRatePercent) : 0
  const serviceFeeCents = Math.floor((netSubtotalCents * safePlatformFeePercent) / 100)
  const tipCents = typeof input.tipCents === 'number' && Number.isFinite(input.tipCents) ? Math.max(0, Math.round(input.tipCents)) : 0
  const storeTipCents = typeof input.storeTipCents === 'number' && Number.isFinite(input.storeTipCents) ? Math.max(0, Math.round(input.storeTipCents)) : 0

  const taxableCents = netSubtotalCents + deliveryFeeCents + serviceFeeCents
  const taxCents = input.taxMode === 'inclusive'
    ? Math.round(taxableCents - taxableCents / (1 + safeTaxRatePercent / 100))
    : Math.round((taxableCents * safeTaxRatePercent) / 100)

  const totalCents = (input.taxMode === 'inclusive' ? taxableCents : taxableCents + taxCents) + tipCents + storeTipCents
  const merchantDelivery = input.fulfilment === 'delivery' && input.merchantDelivery === true
  const deliveryShare = deliveryFeeCents + tipCents

  return {
    subtotalCents,
    discountCents,
    undiscountedTotalCents: discountCents > 0 ? priceMarketplaceOrder({ ...input, discount: null }).totalCents : totalCents,
    storeTipCents,
    taxCents,
    taxMode: input.taxMode,
    deliveryFeeCents,
    distanceFeeCents,
    priorityFeeCents,
    serviceFeeCents,
    tipCents,
    totalCents,
    merchantDelivery,
    split: {
      businessCents: netSubtotalCents + storeTipCents + (merchantDelivery ? deliveryShare : 0),
      courierCents: merchantDelivery ? 0 : deliveryShare,
      platformCents: serviceFeeCents,
    },
    belowMinimum: input.fulfilment === 'delivery' && subtotalCents < (input.minimumOrderCents ?? 0),
  }
}

/**
 * Ledger share rows for both an initial order and post-order adjustment diffs.
 *
 * Inclusive tax is withheld from the merchant's revenue share so collected VAT
 * is accounted for separately without double-counting the total.
 */
export function orderLedgerShares(pricing: MarketplacePricing): readonly OrderLedgerShare[] {
  const deliveryParty: 'business' | 'courier' = pricing.merchantDelivery ? 'business' : 'courier'
  const netSubtotal = pricing.subtotalCents - pricing.discountCents

  // For inclusive VAT/GST, withhold each party's proportional share of the
  // inclusive tax rather than charging the merchant for platform and delivery VAT.
  let businessTaxWithheld = 0
  let platformTaxWithheld = 0
  let deliveryTaxWithheld = 0

  if (pricing.taxMode === 'inclusive' && pricing.taxCents > 0) {
    const taxableBase = netSubtotal + pricing.split.platformCents + pricing.deliveryFeeCents

    if (taxableBase > 0) {
      platformTaxWithheld = Math.round((pricing.taxCents * pricing.split.platformCents) / taxableBase)
      deliveryTaxWithheld = Math.round((pricing.taxCents * pricing.deliveryFeeCents) / taxableBase)
      businessTaxWithheld = pricing.taxCents - platformTaxWithheld - deliveryTaxWithheld
    }
    else {
      businessTaxWithheld = pricing.taxCents
    }
  }

  const shares: OrderLedgerShare[] = [
    { partyType: 'business', kind: 'order_revenue', key: 'food_and_drink', cents: netSubtotal },
    { partyType: 'platform', kind: 'service_fee', key: 'service_fee', cents: pricing.split.platformCents },
    { partyType: 'business', kind: 'order_revenue', key: 'kitchen_tip', cents: pricing.storeTipCents },
    { partyType: deliveryParty, kind: 'delivery_fee', key: 'delivery', cents: pricing.deliveryFeeCents },
    { partyType: deliveryParty, kind: 'tip', key: 'tip', cents: pricing.tipCents },
    { partyType: 'tax', kind: 'tax_collected', key: 'party_tax', cents: pricing.taxCents },
    { partyType: 'business', kind: 'tax_withheld', key: 'tax_inside', cents: -businessTaxWithheld },
  ]
  if (platformTaxWithheld > 0)
    shares.push({ partyType: 'platform', kind: 'tax_withheld', key: 'platform_tax_inside', cents: -platformTaxWithheld })
  if (deliveryTaxWithheld > 0)
    shares.push({ partyType: deliveryParty, kind: 'tax_withheld', key: 'delivery_tax_inside', cents: -deliveryTaxWithheld })

  return shares
}
