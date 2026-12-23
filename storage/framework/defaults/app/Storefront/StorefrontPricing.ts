/**
 * What a storefront cart costs once the store's automatic discounts are
 * applied: "buy 4, get 4 free", "5+ for 20% off", free shipping over a
 * threshold.
 *
 * One function prices for every page and for the checkout, so the cart,
 * each checkout step and the order PlaceOrderAction writes all agree. The
 * pages read SQLite synchronously (see `StorefrontDatabase.ts`), and the
 * action reads through the framework's database; both hand their rows to
 * {@link priceStorefront}, which is pure.
 *
 * Amounts are integer minor units of the cart's currency.
 */

import type { DiscountResult, DiscountRule } from '@stacksjs/commerce/discounts/engine'
import type { CouponRow, DiscountRow } from '@stacksjs/commerce/discounts/rules'
import type { TaxRateRow } from '@stacksjs/commerce/sales-tax'
import type { Database } from 'bun:sqlite'
import { fetchByCode } from '@stacksjs/commerce/discounts/index'
import { applyDiscounts } from '@stacksjs/commerce/discounts/engine'
import { ruleFromCoupon, ruleFromDiscount } from '@stacksjs/commerce/discounts/rules'
import { breakdownFor } from '@stacksjs/commerce/sales-tax'
import { config } from '@stacksjs/config'
import { tableExists } from '@stacksjs/database/runtime'
import { storedBoolean } from '@stacksjs/validation/input'
import { freeShippingThreshold, shippingFor } from '../Actions/Storefront/_shipping'
import { storefrontMoney } from './StorefrontMoney'

export interface StorefrontLine {
  /** The cart item's id. */
  id: number
  productId: number
  categoryId?: number | null
  quantity: number
  unitPrice: number
  compareAtPrice?: number | null
}

export interface StorefrontPrice {
  result: DiscountResult
  subtotal: number
  discount: number
  /** Shipping after any free-shipping discount. */
  shipping: number
  /** Tax on the goods after discounts, added to the total. Shipping is not taxed. */
  tax: number
  total: number
  /** Minor units more needed for the flat free-shipping rule, or 0. */
  remainingForFree: number
}

/**
 * Price lines against rules. Shipping follows the storefront's rule on the
 * subtotal after discounts, and a free-shipping discount can then waive it.
 * `taxRates` are the ones {@link storefrontTaxRates} answers.
 */
export function priceStorefront(lines: readonly StorefrontLine[], rules: readonly DiscountRule[], currency: string, now: Date = new Date(), codes: readonly string[] = [], taxRates: readonly TaxRateRow[] = []): StorefrontPrice {
  const first = applyDiscounts({ lines, rules, codes, now })
  const baseShipping = shippingFor(first.discountedSubtotal, currency)
  const result = applyDiscounts({ lines, rules, codes, shipping: baseShipping, now })
  const { tax } = breakdownFor(result.discountedSubtotal, taxRates)
  return {
    result,
    subtotal: result.subtotal,
    discount: result.discount,
    shipping: result.shippingAfterDiscount,
    tax,
    total: result.total + tax,
    remainingForFree: baseShipping > 0 && result.shippingAfterDiscount > 0
      ? Math.max(0, freeShippingThreshold(currency) - result.discountedSubtotal)
      : 0,
  }
}

/** The configured `commerce.defaultTaxRate`, a percentage, as the engine reads a rate. */
function configuredTaxRates(): TaxRateRow[] {
  const rate = Number((config.commerce as { defaultTaxRate?: number } | undefined)?.defaultTaxRate)
  return rate > 0 ? [{ code: 'default', name: 'Tax', rate }] : []
}

function defaultTaxRate(rows: readonly (TaxRateRow & { is_default?: unknown })[]): TaxRateRow[] {
  const row = rows.find(candidate => storedBoolean(candidate.is_default, false))
  return row ? [row] : configuredTaxRates()
}

/**
 * The rate a storefront order is taxed at: the active `tax_rates` row marked
 * default, else `commerce.defaultTaxRate`, else none.
 *
 * The other rows are not added up. Which of them applies depends on the
 * buyer's country, and this checkout does not ask for one; an app that does
 * picks its rates here, with `activeTaxRates()` from `@stacksjs/commerce`.
 */
export async function storefrontTaxRates(db: any): Promise<TaxRateRow[]> {
  if (!await tableExists('tax_rates', db))
    return configuredTaxRates()
  return defaultTaxRate(await db.selectFrom('tax_rates').where('status', '=', 'active').selectAll().execute())
}

function readTaxRates(db: Database): TaxRateRow[] {
  const present = db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tax_rates'`).get()
  return present ? defaultTaxRate(db.query<TaxRateRow, []>(`SELECT * FROM tax_rates WHERE status = 'active'`).all()) : configuredTaxRates()
}

/**
 * The store's automatic discounts, plus the discounts and coupons whose codes
 * were entered, read from SQLite for a server-rendered page. A database
 * without the `discounts` table (not migrated since it was added) has none,
 * rather than an empty cart.
 */
export function readDiscountRules(db: Database, codes: readonly string[] = []): DiscountRule[] {
  const wanted = new Set(codes.map(code => code.trim().toUpperCase()).filter(Boolean))
  const rules: DiscountRule[] = []
  const keep = (build: () => DiscountRule) => {
    try {
      rules.push(build())
    }
    catch {
      // A row the engine cannot read is skipped, never the whole cart.
    }
  }

  try {
    const wantedList = [...wanted]
    const discountRows = wantedList.length > 0
      ? db.query<DiscountRow, string[]>(
          `SELECT * FROM discounts WHERE code IS NULL OR code = '' OR UPPER(code) IN (${wantedList.map((_, i) => `?${i + 1}`).join(', ')})`,
        ).all(...wantedList)
      : db.query<DiscountRow, []>(`SELECT * FROM discounts WHERE code IS NULL OR code = ''`).all()
    for (const row of discountRows) {
      if (!row.code || wanted.has(row.code.toUpperCase()))
        keep(() => ruleFromDiscount(row))
    }
  }
  catch {
    // No discounts table yet.
  }

  if (wanted.size) {
    try {
      const wantedList = [...wanted]
      const couponRows = db.query<CouponRow, string[]>(
        `SELECT * FROM coupons WHERE UPPER(code) IN (${wantedList.map((_, i) => `?${i + 1}`).join(', ')})`,
      ).all(...wantedList)
      for (const row of couponRows) {
        if (row.code && wanted.has(row.code.toUpperCase()) && !rules.some(r => r.code?.toUpperCase() === row.code.toUpperCase()))
          keep(() => ruleFromCoupon(row))
      }
    }
    catch {
      // No coupons table.
    }
  }

  return rules
}

/** The store's automatic discounts only. */
export function readAutomaticDiscounts(db: Database): DiscountRule[] {
  return readDiscountRules(db)
}

/** The code a cart carries, or none (also when the column is not migrated yet). */
export function readCartCode(db: Database, cartId: number): string[] {
  try {
    const row = db.query<{ discount_code: string | null }, [number]>(`SELECT discount_code FROM carts WHERE id = ?1`).get(cartId)
    return row?.discount_code ? [row.discount_code] : []
  }
  catch {
    return []
  }
}

interface CartLineRow {
  id: number
  quantity: number | string
  unit_price: number | string
  product_id: number | null
  category_id: number | null
}

/** A cart's lines, joined to their products, for {@link priceStorefront}. */
export function readCartLines(db: Database, cartId: number): StorefrontLine[] {
  const query = (category: string) => db.query<CartLineRow, [number]>(`
    SELECT ci.id, ci.quantity, ci.unit_price, p.id AS product_id, ${category} AS category_id
    FROM cart_items ci
    LEFT JOIN products p ON p.slug = ci.product_sku
    WHERE ci.cart_id = ?1
    ORDER BY ci.id ASC
  `).all(cartId)

  let rows: CartLineRow[]
  try {
    rows = query('p.category_id')
  }
  catch {
    // An older products table without categories still prices; category
    // targeted discounts just do not match it.
    rows = query('NULL')
  }

  return rows
    .filter(row => row.product_id != null && Number(row.quantity) > 0)
    .map(row => ({
      id: Number(row.id),
      productId: Number(row.product_id),
      categoryId: row.category_id == null ? null : Number(row.category_id),
      quantity: Number(row.quantity),
      unitPrice: Math.round(Number(row.unit_price)),
    }))
}

export interface StorefrontPricedSummary {
  subtotal: number
  discount: number
  shipping: number
  total: number
  subtotalLabel: string
  shippingLabel: string
  /** Empty when no tax is charged. */
  taxLabel: string
  totalLabel: string
  freeShippingNote: string
  /** "-$10.00", or empty when nothing was taken off. */
  discountLabel: string
  /** The discounts applied, joined: "BUY 4, GET 4 FREE". */
  discountTitle: string
}

/**
 * A cart's priced totals as the order summary shows them, or null when they
 * cannot be worked out, so the page falls back to its undiscounted summary
 * rather than to an empty cart.
 */
export function storefrontCartSummary(db: Database, cartId: number, currency: string): StorefrontPricedSummary | null {
  try {
    const codes = readCartCode(db, cartId)
    const priced = priceStorefront(readCartLines(db, cartId), readDiscountRules(db, codes), currency, new Date(), codes, readTaxRates(db))
    return pricedSummary(priced, currency)
  }
  catch (error) {
    console.warn(`[storefront] cart ${cartId} priced without discounts: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

/**
 * Dialect-agnostic async version of {@link storefrontCartSummary} powered by
 * `@stacksjs/database/runtime`, working identically on SQLite, PostgreSQL, and MySQL.
 */
export async function storefrontCartSummaryAsync(db: any, cartId: number, currency: string): Promise<StorefrontPricedSummary | null> {
  try {
    let codes: string[] = []
    try {
      const codeRow = await db.selectFrom('carts').select(['discount_code']).where('id', '=', cartId).executeTakeFirst()
      if (codeRow?.discount_code)
        codes = [String(codeRow.discount_code)]
    }
    catch {
      codes = []
    }

    let lineRows: CartLineRow[] = []
    try {
      lineRows = await db
        .selectFrom('cart_items as ci')
        .leftJoin('products as p', 'p.slug', '=', 'ci.product_sku')
        .select(['ci.id', 'ci.quantity', 'ci.unit_price', 'p.id as product_id', 'p.category_id as category_id'])
        .where('ci.cart_id', '=', cartId)
        .orderBy('ci.id', 'asc')
        .execute()
    }
    catch {
      lineRows = await db
        .selectFrom('cart_items as ci')
        .leftJoin('products as p', 'p.slug', '=', 'ci.product_sku')
        .select(['ci.id', 'ci.quantity', 'ci.unit_price', 'p.id as product_id'])
        .where('ci.cart_id', '=', cartId)
        .orderBy('ci.id', 'asc')
        .execute()
    }

    const lines: StorefrontLine[] = lineRows
      .filter(row => row.product_id != null && Number(row.quantity) > 0)
      .map(row => ({
        id: Number(row.id),
        productId: Number(row.product_id),
        categoryId: row.category_id == null ? null : Number(row.category_id),
        quantity: Number(row.quantity),
        unitPrice: Math.round(Number(row.unit_price)),
      }))

    const rules: DiscountRule[] = []
    const keep = (build: () => DiscountRule) => {
      try {
        rules.push(build())
      }
      catch {
        // Skip unreadable rule rows
      }
    }

    try {
      const discountRows: DiscountRow[] = [
        ...await db.selectFrom('discounts').selectAll().whereNull('code').execute(),
        ...await fetchByCode<DiscountRow>('discounts', codes, db),
      ]
      for (const row of discountRows)
        keep(() => ruleFromDiscount(row))
    }
    catch {
      // No discounts table yet.
    }

    if (codes.length) {
      try {
        for (const row of await fetchByCode<CouponRow>('coupons', codes, db)) {
          if (row.code && !rules.some(r => r.code?.toUpperCase() === row.code.toUpperCase()))
            keep(() => ruleFromCoupon(row))
        }
      }
      catch {
        // No coupons table.
      }
    }

    const priced = priceStorefront(lines, rules, currency, new Date(), codes, await storefrontTaxRates(db))
    return pricedSummary(priced, currency)
  }
  catch (error) {
    console.warn(`[storefront] cart ${cartId} priced without discounts: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

/** Labels for a priced cart. */
export function pricedSummary(priced: StorefrontPrice, currency: string): StorefrontPricedSummary {
  const merchandise = priced.result.applied.filter(a => a.class !== 'shipping')
  return {
    subtotal: priced.subtotal,
    discount: priced.discount,
    shipping: priced.shipping,
    total: priced.total,
    subtotalLabel: storefrontMoney(priced.subtotal, currency),
    shippingLabel: priced.shipping === 0 ? 'Free' : storefrontMoney(priced.shipping, currency),
    taxLabel: priced.tax > 0 ? storefrontMoney(priced.tax, currency) : '',
    totalLabel: storefrontMoney(priced.total, currency),
    freeShippingNote: priced.remainingForFree > 0
      ? `Add ${storefrontMoney(priced.remainingForFree, currency)} more for free shipping.`
      : '',
    discountLabel: priced.discount > 0 ? `-${storefrontMoney(priced.discount, currency)}` : '',
    discountTitle: merchandise.map(a => a.title).join(', '),
  }
}
