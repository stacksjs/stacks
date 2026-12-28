import { Action } from '@stacksjs/actions/runtime'
import { config } from '@stacksjs/config'
import { db, lockRow, sqlDateTime } from '@stacksjs/database/runtime'
import { refuse } from '@stacksjs/router'
import { randomUUIDv7 } from 'bun'
import { readCartCookie, writeCartCookie } from '../../Storefront/CartCookie'
import { cartInteger, refreshCartTotals } from '../../Storefront/CartItems'
import { storefrontCurrency } from '../../Storefront/StorefrontMoney'

const CART_COOKIE = 'stacks_cart'
const COOKIE_OPTS = {
  path: '/',
  httpOnly: true,
  sameSite: 'lax' as const,
  maxAge: 60 * 60 * 24 * 30, // 30 days
}

/**
 * Add a product to the shopper's cart.
 *
 * - Anonymous, cookie-keyed: a `stacks_cart` cookie holds a random
 *   `session_token` that points at a row in `carts`. We create the cart
 *   on first add so empty visitors don't litter the table.
 * - Idempotent per product: if the same slug is already in the cart we
 *   bump the existing line's quantity instead of inserting a duplicate.
 * - Form vs XHR: a normal HTML form post goes on to the cart, or to the
 *   page its `redirect` field names when that is a page of this shop
 *   (`next` below never follows another site); XHR callers (the cart
 *   drawer) get JSON and stay on the current page.
 */
export default new Action({
  name: 'AddToCartAction',
  description: 'Add a product to the anonymous cart, keyed by cookie session.',
  method: 'POST',
  // The field was followed wherever it pointed, so a link could send a
  // shopper to any site after adding to the cart. The router follows only a
  // path of this application, and goes back to the form's page otherwise.
  next: (_result: unknown, request: RequestInstance) => String(request.get('redirect') ?? '') || '/cart',

  async handle(request) {
    const slug = String(request.get('slug') ?? '').trim()
    const rawQty = request.get('quantity')
    const quantity = rawQty === undefined ? 1 : cartInteger(rawQty)
    if (!quantity || quantity > 99)
      return refuse('Enter a whole quantity from 1 to 99.', { field: 'quantity' })

    if (!slug)
      return refuse('Choose a product to add.', { field: 'slug' })

    const product = await db
      .selectFrom('products')
      .where('slug', '=', slug)
      // A boolean, not 1: PostgreSQL has no boolean = integer (#3005).
      .where('is_available', '=', true)
      .selectAll()
      .executeTakeFirst()

    if (!product)
      return refuse('That product is no longer available.', { status: 404 })

    const token = readCartCookie(request, CART_COOKIE)
    const result = await db.transaction(async (rawTx) => {
      const tx = rawTx as unknown as typeof db
      // Lock the cart before reading its lines, including when the product has no line yet.
      const existingCart = token
        ? await lockRow(tx, 'carts', { session_token: token, status: 'active' })
        : null
      let cart = existingCart
      const newToken = existingCart ? null : randomUUIDv7()
      if (newToken) {
        await tx
          .insertInto('carts')
          .values({
            status: 'active',
            total_items: 0,
            subtotal: 0,
            total: 0,
            // The store's currency: unit_price and the totals are minor units of it.
            currency: storefrontCurrency(config.commerce?.currency),
            session_token: newToken,
            checkout_step: 'cart',
            // The cart lasts as long as the cookie that finds it (#3017).
            expires_at: sqlDateTime(new Date(Date.now() + COOKIE_OPTS.maxAge * 1000)),
          })
          .execute()
        // Re-read by session_token: bun-query-builder's `returningAll()`
        // returns metadata (lastInsertRowid) on sqlite rather than the
        // full row, so we look up by newToken to grab a real id we can use
        // for the cart_items FK.
        cart = await tx
          .selectFrom('carts')
          .where('session_token', '=', newToken)
          .selectAll()
          .executeTakeFirst()
      }

      if (!cart)
        throw new Error('Could not load the new cart.')

      // Look for an existing line for the same product to bump quantity.
      const existingItem = await tx
        .selectFrom('cart_items')
        .where('cart_id', '=', cart.id)
        .where('product_sku', '=', product.slug)
        .selectAll()
        .executeTakeFirst()

      if (existingItem) {
        const newQty = Number(existingItem.quantity) + quantity
        if (newQty > 99)
          return null
        const unitPrice = Number(product.price)
        await tx
          .updateTable('cart_items')
          .set({
            quantity: newQty,
            unit_price: unitPrice,
            total_price: newQty * unitPrice,
          })
          .where('id', '=', existingItem.id)
          .execute()
      }
      else {
        await tx
          .insertInto('cart_items')
          .values({
            cart_id: cart.id,
            quantity,
            unit_price: Number(product.price),
            total_price: quantity * Number(product.price),
            product_name: product.name,
            product_sku: product.slug,
            product_image: product.image_url,
          })
          .execute()
      }

      await refreshCartTotals(tx, cart.id)
      return { cartId: cart.id, newToken }
    })

    if (!result)
      return refuse('Your cart can hold up to 99 of this item.', { field: 'quantity' })
    if (result.newToken)
      writeCartCookie(request, CART_COOKIE, result.newToken, COOKIE_OPTS)

    return { ok: true, cart_id: result.cartId }
  },
})
