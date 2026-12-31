/**
 * Server-side order-total recomputation (stacksjs/stacks#1879 Co-13).
 *
 * Derives subtotal + tax + shipping + discount from the line items + current
 * product prices + current tax rates (either a legacy single `taxRateId` or
 * multi-component jurisdiction/class/compound/VAT-inclusive tax breakdown) +
 * shipping, returns the canonical totals, and (optionally) compares against a
 * client-supplied total to flag drift.
 *
 * Currency: all amounts are integer cents (or your currency's smallest unit).
 */

import type { BreakdownOptions, TaxBreakdown, TaxRateRow } from '../sales-tax'
import { db } from '@stacksjs/database/runtime'
import { breakdownFor, multiplierOf } from '../sales-tax'
import { activeTaxRates } from '../tax/breakdown'

export interface RecomputeLineItem {
  /** Product ID — used to look up the current canonical unit price. */
  productId: number
  /** Quantity ordered. */
  quantity: number
  /**
   * Optional override unit price in cents. When set, used INSTEAD
   * of the product table lookup — for grandfathered prices, admin
   * discounts, or B2B contract pricing. Document the override in
   * the order metadata so the audit trail is traceable.
   */
  unitPriceCents?: number
}

export interface RecomputeOrderInput {
  /** Server-built line items. Quantities and product IDs only — prices
   *  default to the products table. */
  items: ReadonlyArray<RecomputeLineItem>
  /** Optional legacy single tax rate ID to apply. Looked up server-side;
   *  rate is applied to taxable base (subtotal - discount, plus shipping when
   *  `taxShipping` is true). */
  taxRateId?: number
  /** Optional inline multi-component tax rates to evaluate via `breakdownFor()`. */
  taxRates?: ReadonlyArray<TaxRateRow>
  /** Optional multi-component tax options (country, region/state, postalPrefix,
   *  taxClass, exempt, codes, compound, taxInclusive). When supplied without
   *  `taxRateId` or `taxRates`, active rates are loaded from `tax_rates`. */
  taxOptions?: BreakdownOptions
  /** Explicitly load active rates from `tax_rates` and compute a full
   *  multi-component breakdown even when `taxOptions` is omitted. */
  useTaxBreakdown?: boolean
  /** When `true`, shipping cents are included in the taxable base. Defaults to `false`. */
  taxShipping?: boolean
  /** Optional shipping rate cents. Apps that pre-validate the zone
   *  (#1879 Co-11) pass the resolved cost here. */
  shippingCents?: number
  /** Optional flat discount in cents (e.g. from coupon). Applied to
   *  subtotal before tax. */
  discountCents?: number
  /** Optional client-supplied total in cents for drift detection. */
  clientTotalCents?: number
  /** Max acceptable drift between client total and canonical total,
   *  default 5 cents. Drift past this returns `priceChanged: true`. */
  maxDriftCents?: number
}

export interface RecomputeOrderResult {
  /** Sum of line-item subtotals (qty × unit price) in cents. */
  subtotalCents: number
  /** Discount applied (>= 0). */
  discountCents: number
  /** Tax in cents, computed from the taxable base. */
  taxCents: number
  /** Shipping cost in cents. */
  shippingCents: number
  /** Final total in cents. */
  totalCents: number
  /** Itemised tax breakdown when multi-component tax calculation was used. */
  taxBreakdown?: TaxBreakdown
  /** Per-line resolved unit prices, for the audit trail. */
  resolvedItems: Array<{ productId: number, quantity: number, unitPriceCents: number, lineCents: number }>
  /** Set when `clientTotalCents` was provided and differs from
   *  canonical by more than `maxDriftCents`. Caller should reject
   *  the checkout and ask the user to re-confirm. */
  priceChanged: boolean
  /** Absolute drift in cents (always >= 0). */
  diffCents: number
}

/**
 * Fetch the current canonical unit price for each product id.
 * Bulk single-query so a 10-item cart isn't a 10-query stampede.
 * Returns a Map keyed by product id.
 */
async function fetchProductPrices(ids: number[]): Promise<Map<number, number>> {
  if (ids.length === 0) return new Map()

  const rows = await db
    .selectFrom('products')
    .where('id', 'in', ids)
    .select(['id', 'price'])
    .execute() as Array<{ id: number, price: number | string }>
  const out = new Map<number, number>()

  for (const r of rows) {
    // Some schemas store price as DECIMAL/string — coerce to cents.
    const cents = Number(r.price)
    if (Number.isFinite(cents))
      out.set(r.id, Math.round(cents))
  }

  return out
}

/**
 * Look up a single active legacy tax rate by id and return its decimal
 * multiplier (e.g. `0.0875` for `8.75`% stored in `tax_rates.rate`).
 */
async function fetchTaxRate(id: number): Promise<number> {
  try {
    const row = await db
      .selectFrom('tax_rates')
      .where('id', '=', id)
      .where('status', '=', 'active')
      .select(['rate'])
      .executeTakeFirst()
    return multiplierOf(row?.rate)
  }
  catch {
    return 0
  }
}

export async function recomputeOrderTotals(input: RecomputeOrderInput): Promise<RecomputeOrderResult> {
  // Only query products that don't already have an explicit unitPriceCents override.
  const productIdsToFetch = input.items
    .filter(i => i.unitPriceCents === undefined)
    .map(i => i.productId)
  const priceMap = await fetchProductPrices(productIdsToFetch)

  let subtotalCents = 0
  const resolvedItems: RecomputeOrderResult['resolvedItems'] = []

  for (const item of input.items) {
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
      throw new RangeError(`Invalid item quantity for product ${item.productId}: expected positive integer`)
    }

    const unitCents = item.unitPriceCents ?? priceMap.get(item.productId)
    if (unitCents === undefined) {
      throw new Error(`Product ${item.productId} not found`)
    }

    if (!Number.isFinite(unitCents) || unitCents < 0) {
      throw new RangeError(`Invalid unit price for product ${item.productId}: expected non-negative finite cents`)
    }

    const lineCents = Math.round(unitCents * item.quantity)
    subtotalCents += lineCents
    resolvedItems.push({
      productId: item.productId,
      quantity: item.quantity,
      unitPriceCents: unitCents,
      lineCents,
    })
  }

  // Validate and round discountCents & shippingCents to non-negative safe integers.
  if (input.discountCents !== undefined && (!Number.isFinite(input.discountCents) || input.discountCents < 0)) {
    throw new RangeError(`Invalid discountCents: expected non-negative finite number`)
  }

  if (input.shippingCents !== undefined && (!Number.isFinite(input.shippingCents) || input.shippingCents < 0)) {
    throw new RangeError(`Invalid shippingCents: expected non-negative finite number`)
  }

  const roundedDiscount = Math.round(input.discountCents ?? 0)
  const roundedShipping = Math.round(input.shippingCents ?? 0)

  if (!Number.isSafeInteger(roundedDiscount)) {
    throw new RangeError(`Invalid discountCents: exceeds safe integer range`)
  }

  if (!Number.isSafeInteger(roundedShipping)) {
    throw new RangeError(`Invalid shippingCents: exceeds safe integer range`)
  }

  // Cap discount at subtotal so totalCents can never become negative.
  const discountCents = Math.min(subtotalCents, Math.max(0, roundedDiscount))
  const shippingCents = Math.max(0, roundedShipping)

  // Taxable base: (subtotal - discount), plus shipping when `taxShipping` is true.
  const taxableCents = Math.max(0, subtotalCents - discountCents + (input.taxShipping ? shippingCents : 0))

  const wantsBreakdown = input.taxRates !== undefined
    || input.useTaxBreakdown === true
    || (input.taxOptions !== undefined && input.taxRateId == null)

  let taxCents = 0
  let taxBreakdown: TaxBreakdown | undefined

  if (wantsBreakdown) {
    const rates = input.taxRates ?? await activeTaxRates(input.taxOptions)
    taxBreakdown = breakdownFor(taxableCents, rates, input.taxOptions)
    taxCents = taxBreakdown.tax
  }
  else if (input.taxRateId != null) {
    const taxRate = await fetchTaxRate(input.taxRateId)
    taxCents = Math.round(taxableCents * taxRate)
  }

  const totalCents = taxBreakdown?.taxInclusive
    ? Math.max(0, subtotalCents - discountCents + shippingCents)
    : Math.max(0, subtotalCents - discountCents + taxCents + shippingCents)

  const maxDrift = input.maxDriftCents ?? 5
  let priceChanged = false
  let diffCents = 0

  if (input.clientTotalCents != null) {
    diffCents = Math.abs(totalCents - input.clientTotalCents)
    priceChanged = diffCents > maxDrift
  }

  return {
    subtotalCents,
    discountCents,
    taxCents,
    shippingCents,
    totalCents,
    ...(taxBreakdown !== undefined && { taxBreakdown }),
    resolvedItems,
    priceChanged,
    diffCents,
  }
}
