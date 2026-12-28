import type { DiscountRule } from '@stacksjs/commerce/discounts/engine'
import type { StorefrontLine } from '../../Storefront/StorefrontPricing'
import { randomBytes } from 'node:crypto'
import { randomUUIDv7 } from 'bun'
import { Action } from '@stacksjs/actions/runtime'
import { customers, discounts, orders } from '@stacksjs/commerce'
import { config } from '@stacksjs/config'
import { db, getDatabaseDialect, lockRow, sqlDateTime, sqlHelpers } from '@stacksjs/database/runtime'
import { refuse } from '@stacksjs/router'
import { sendOrderConfirmation } from '../../Mail/OrderConfirmation'
import { readCartCookie } from '../../Storefront/CartCookie'
import { refreshCartTotals } from '../../Storefront/CartItems'
import { DISCOUNT_CODE_MESSAGES } from '../../Storefront/DiscountCodeMessages'
import { storefrontCurrency } from '../../Storefront/StorefrontMoney'
import { priceStorefront, storefrontTaxRates } from '../../Storefront/StorefrontPricing'

class CartChanged extends Error {}
class DiscountUnavailable extends Error {}

const CART_COOKIE = 'stacks_cart'

/**
 * Step 3 of multi-step checkout — the actual "place order" call.
 *
 * Pulls everything we collected in earlier steps off the cart row
 * (email + shipping_*), creates a Customer if we don't have one for
 * this email yet, prices the cart with the store's automatic discounts
 * (the same `priceStorefront` the cart and checkout pages show), and
 * writes the order, its lines and the stock it takes in ONE transaction
 * through `commerce.orders.placeOrder`: a line that cannot be stocked
 * refuses the order instead of overselling, and a double-submitted form
 * returns the order the first submit placed.
 *
 * The confirmation page is opened with the order's unguessable
 * `tracking_token` as `?key=`, so a sequential order id alone shows
 * nobody's name, email or address.
 *
 * No real card is charged — a payment call would slot in between the
 * pricing and the placement. The mock card form on the payment view
 * doesn't actually submit any sensitive data.
 */
export default new Action({
  name: 'PlaceOrderAction',
  description: 'Convert the active cart into an Order + OrderItems.',
  method: 'POST',
  // A browser form goes to the order it placed; a script gets its id and totals.
  next: (result: { order_id: number, key: string }) => `/orders/${result.order_id}?key=${encodeURIComponent(result.key)}`,

  async handle(request) {
    const token = readCartCookie(request, CART_COOKIE)
    if (!token)
      return refuse('Your cart is empty.', { status: 400 })

    const cart = await db
      .selectFrom('carts')
      .where('session_token', '=', token)
      .selectAll()
      .executeTakeFirst()

    if (!cart || (cart.status !== 'active' && cart.status !== 'converted'))
      return refuse('Your cart is empty.', { status: 400 })

    // A second submit of a cart that already became an order (a double click,
    // a resubmitted form after a slow response) lands on that order.
    if (cart.status === 'converted') {
      const placed = await orders.findOrderByIdempotencyKey(`storefront-cart-${cart.id}`)
      if (placed?.tracking_token)
        return { ok: true, order_id: Number(placed.id), key: String(placed.tracking_token), total: Number(placed.total_amount) }
      return refuse('Your cart is empty.', { status: 400 })
    }

    const items = await db
      .selectFrom('cart_items')
      .where('cart_id', '=', cart.id)
      .selectAll()
      .execute()

    if (items.length === 0)
      return refuse('Your cart is empty.', { status: 400 })

    const required = [cart.email, cart.shipping_name, cart.shipping_address, cart.shipping_city, cart.shipping_state, cart.shipping_zip]
    if (required.some(value => typeof value !== 'string' || !value.trim()))
      return refuse('Checkout details are incomplete. Go back and fill in your email and shipping address.')

    // Every cart line has to still be a product we sell — batch-fetched in one query.
    const uniqueSkus = [...new Set(items.map(item => String(item.product_sku ?? '')).filter(Boolean))]
    const productRows = uniqueSkus.length > 0
      ? await db
          .selectFrom('products')
          .where('slug', 'in', uniqueSkus)
          .selectAll()
          .execute()
      : []
    const products = new Map<string, (typeof productRows)[number]>()
    for (const row of productRows)
      products.set(String(row.slug), row)

    for (const item of items) {
      const product = products.get(String(item.product_sku ?? ''))
      if (!product || product.is_available === 0 || (product.is_available as unknown) === false)
        return refuse(`${item.product_name || 'An item in your cart'} is no longer available. Remove it to continue.`)
    }

    // Integer minor units of the cart's currency, priced from the authoritative
    // catalog `products.price` rather than a potentially stale `cart_items.unit_price`.
    const currency = storefrontCurrency(cart.currency)
    const lines: StorefrontLine[] = []
    for (const item of items) {
      const product = products.get(String(item.product_sku ?? ''))!
      const quantity = Number(item.quantity)
      if (!Number.isInteger(quantity) || quantity <= 0)
        return refuse('Your cart contains an invalid item quantity.', { status: 400 })
      const catalogPrice = Math.round(Number(product.price))
      if (!Number.isFinite(catalogPrice) || catalogPrice < 0)
        return refuse(`${item.product_name || 'An item in your cart'} has an invalid price.`, { status: 400 })
      lines.push({
        id: Number(item.id),
        productId: Number(product.id),
        categoryId: product.category_id == null ? null : Number(product.category_id),
        quantity,
        unitPrice: catalogPrice,
      })
    }

    // Let the shopper review a new catalog price and any change in shipping.
    const changed = lines.flatMap((line, index) => {
      const original = items[index]!
      return line.unitPrice === Number(original.unit_price) ? [] : [{ line, original }]
    })
    if (changed.length) {
      await db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as typeof db
        // Match cart edits' lock order and leave converted carts untouched.
        const current = await lockRow(tx, 'carts', { id: cart.id, session_token: token, status: 'active' })
        if (!current)
          return
        for (const { line, original } of changed) {
          await tx.updateTable('cart_items')
            .set({ unit_price: line.unitPrice, total_price: line.unitPrice * line.quantity })
            .where('id', '=', line.id)
            .where('cart_id', '=', cart.id)
            .where('product_sku', '=', original.product_sku)
            .where('unit_price', '=', original.unit_price)
            .where('quantity', '=', line.quantity)
            .execute()
        }
        await refreshCartTotals(tx, cart.id)
      })
      return refuse('A price changed. Review your updated cart before placing the order.', { status: 409 })
    }

    const codes: string[] = cart.discount_code ? [String(cart.discount_code)] : []
    let rules: DiscountRule[] = []
    try {
      rules = await discounts.fetchRules({ codes })
    }
    catch (error) {
      // The cart showed its discounts, so an order placed without them would
      // charge a price the shopper never saw.
      console.error(`[PlaceOrderAction] discounts could not be read: ${error instanceof Error ? error.message : String(error)}`)
      return refuse('We could not check the discounts on your order. You have not been charged; please try again in a moment.', { status: 503 })
    }
    const priced = priceStorefront(lines, rules, currency, new Date(), codes, await storefrontTaxRates(db))

    // The code was good when it was applied; it can have expired or run out
    // since. Say so and take it off, rather than charge a price the shopper
    // was not shown.
    const rejected = priced.result.rejectedCodes[0]
    if (rejected) {
      await db.updateTable('carts').set({ discount_code: null, updated_at: sqlDateTime() }).where('id', '=', cart.id).execute()
      return refuse(`${DISCOUNT_CODE_MESSAGES[rejected.reason]} We took it off your cart; check the new total and place your order again.`, { status: 409 })
    }
    const discountTitle = priced.result.applied.filter(a => a.class !== 'shipping').map(a => a.title).join(', ')

    // One customer per email — repeat shoppers reuse the same row so
    // the dashboard's customer total isn't inflated by checkouts.
    const cartEmail = String(cart.email ?? '')
    const cartShippingName = String(cart.shipping_name ?? '')
    const existingCustomer = await db
      .selectFrom('customers')
      .where('email', '=', cartEmail)
      .selectAll()
      .executeTakeFirst()

    // Through commerce's store, which fills what the table requires and the
    // checkout does not ask for, such as the avatar (#3017).
    const customer = existingCustomer
      ?? await customers.store({ name: cartShippingName, email: cartEmail, uuid: randomUUIDv7() } as never)

    const fullAddress = [
      cart.shipping_address,
      [cart.shipping_city, cart.shipping_state, cart.shipping_zip].filter(Boolean).join(', '),
    ].filter(Boolean).join('\n')

    const trackingToken = randomBytes(24).toString('base64url')

    // Stock is taken only where it is tracked; NULL means "not counted".
    const inventory = items
      .map(item => ({ product: products.get(String(item.product_sku ?? ''))!, quantity: Number(item.quantity) }))
      .filter(({ product }) => product.inventory_count != null)
      .map(({ product, quantity }) => ({ id: Number(product.id), delta: -quantity }))

    const placed = await orders.placeOrder({
      order: {
        customer_id: customer.id,
        status: 'PROCESSING',
        order_type: 'shipping',
        total_amount: priced.total,
        discount_amount: priced.discount,
        tax_amount: priced.tax,
        currency,
        delivery_fee: priced.shipping,
        delivery_address: fullAddress,
        tracking_token: trackingToken,
      } as never,
      items: items.map((item) => {
        const product = products.get(String(item.product_sku ?? ''))!
        return {
          productId: Number(product.id),
          quantity: Number(item.quantity),
          price: Math.round(Number(product.price)),
        }
      }),
      inventory: mergeInventory(inventory),
      idempotencyKey: `storefront-cart-${cart.id}`,
      afterOrderInsert: async (trx) => {
        // Cart edits take this same parent lock. Compare the inputs used for
        // pricing and delivery before consuming the cart or redeeming a code.
        const current = await lockRow(trx, 'carts', { id: cart.id, session_token: token, status: 'active' })
        const fields = ['email', 'shipping_name', 'shipping_address', 'shipping_city', 'shipping_state', 'shipping_zip', 'currency', 'discount_code'] as const
        if (!current || fields.some(field => current[field] !== cart[field]))
          throw new CartChanged()

        // A plain MySQL SELECT can still see the transaction's earlier snapshot.
        // Read the whole cart under lock so new lines are detected as well.
        const dialect = sqlHelpers(getDatabaseDialect())
        const lock = dialect.isMysql || dialect.isPostgres ? ' FOR UPDATE' : ''
        const rows: Record<string, unknown>[] = await trx.unsafe(
          `SELECT id, product_sku, quantity, unit_price FROM cart_items WHERE cart_id = ${dialect.param(1)}${lock}`,
          [cart.id],
        )
        const byId = new Map(rows.map(row => [String(row.id), row]))
        if (rows.length !== items.length || items.some((item: Record<string, unknown>) => {
          const row = byId.get(String(item.id))
          return !row || row.product_sku !== item.product_sku
            || Number(row.quantity) !== Number(item.quantity)
            || Number(row.unit_price) !== Number(item.unit_price)
        }))
          throw new CartChanged()

        await trx.updateTable('carts').set({ status: 'converted', checkout_step: 'placed', updated_at: sqlDateTime() }).where('id', '=', cart.id).execute()
        // A trigger may change only the checkout step while leaving the cart active.
        const converted = await lockRow(trx, 'carts', { id: cart.id, session_token: token, status: 'converted', checkout_step: 'placed' })
        if (!converted)
          throw new CartChanged()
        if (priced.result.applied.length) {
          const outcomes = await discounts.redeemApplied(priced.result.applied)
          if (outcomes.some(outcome => !outcome.ok))
            throw new DiscountUnavailable()
        }
      },
    }).catch((error: unknown) => {
      if (error instanceof CartChanged)
        return error
      if (error instanceof DiscountUnavailable)
        return null
      throw error
    })

    if (placed instanceof CartChanged)
      return refuse('Your cart changed during checkout. Review your cart and shipping details before placing your order again.', { status: 409 })

    if (!placed)
      return refuse('A discount is no longer available. Review your cart and try again.', { status: 409 })

    if (!placed.ok) {
      if (placed.reason === 'out-of-stock')
        return refuse('Sorry, part of your order just sold out. Check your cart and try again.', { status: 409 })
      throw placed.error instanceof Error ? placed.error : new Error(`Order placement failed: ${placed.reason}`)
    }

    const order = placed.order as Record<string, unknown>
    const key = String(order.tracking_token || trackingToken)

    request.cookies?.delete?.(CART_COOKIE, { path: '/' })

    // Only send the confirmation email for freshly created orders — replayed
    // idempotent checkouts must not send duplicate emails or double-redeem discounts.
    if (!placed.replayed) {
      const baseUrl = (() => {
        let raw = process.env.APP_URL || config.app.url || ''
        if (raw && !/^https?:\/\//i.test(raw)) raw = `https://${raw}`
        return raw.replace(/\/$/, '')
      })()
      sendOrderConfirmation({
        to: cartEmail,
        orderId: Number(order.id),
        customerName: cartShippingName || customer.name,
        items: items.map((row) => {
          const product = products.get(String(row.product_sku ?? ''))!
          const qty = Number(row.quantity)
          const catalogPrice = Math.round(Number(product.price))
          return {
            name: String(row.product_name ?? ''),
            qty,
            lineTotal: qty * catalogPrice,
          }
        }),
        currency,
        subtotal: priced.subtotal,
        discount: priced.discount,
        discountTitle,
        shipping: priced.shipping,
        tax: priced.tax,
        total: priced.total,
        shippingAddress: fullAddress,
        orderUrl: `${baseUrl}/orders/${order.id}?key=${encodeURIComponent(key)}`,
      }).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err)
        console.error(`[PlaceOrderAction] order receipt email failed for order #${order.id}:`, message)
      })
    }

    return {
      ok: true,
      order_id: Number(order.id),
      key,
      total: priced.total,
      subtotal: priced.subtotal,
      discount: priced.discount,
      shipping: priced.shipping,
      tax: priced.tax,
    }
  },
})

/** One stock movement per product, so two lines of one product are checked together. */
function mergeInventory(moves: Array<{ id: number, delta: number }>): Array<{ id: number, delta: number }> {
  const merged = new Map<number, number>()
  for (const { id, delta } of moves)
    merged.set(id, (merged.get(id) ?? 0) + delta)
  return [...merged].map(([id, delta]) => ({ id, delta }))
}
