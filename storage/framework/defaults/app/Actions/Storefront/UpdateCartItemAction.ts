import { Action } from '@stacksjs/actions/runtime'
import { db } from '@stacksjs/database/runtime'
import { refuse, response } from '@stacksjs/router'
import { readCartCookie } from '../../Storefront/CartCookie'

const CART_COOKIE = 'stacks_cart'

/**
 * Change the quantity of a cart line, or remove it (quantity=0).
 * Scoped by the caller's cart cookie so one shopper can't poke at
 * another's cart by guessing item ids.
 *
 * The cart page posts plain forms here. The router sends that browser back
 * to the cart with the notice below, and a `fetch()` caller gets the totals
 * (stacksjs/stacks#3312).
 */
export default new Action({
  name: 'UpdateCartItemAction',
  description: 'Update or remove a cart item by id, scoped to caller cookie.',
  method: 'POST',
  // A changed quantity shows on the page itself. A line that disappears
  // needs saying.
  notice: (_result: unknown, request: any) => Number(request.get('quantity') ?? 1) === 0 ? 'Removed from your cart.' : '',

  async handle(request: any) {
    const itemId = Number(request.get('item_id') ?? 0)
    const rawQty = Number(request.get('quantity') ?? 1)
    if (!Number.isInteger(itemId) || itemId <= 0)
      return refuse('Invalid cart item.', { status: 422 })
    if (!Number.isFinite(rawQty))
      return refuse('Invalid quantity.', { status: 422 })
    const quantity = Math.max(0, Math.min(99, Math.floor(rawQty)))

    // HMAC-verified cookie. Tampered tokens look like "no cookie" so
    // an attacker can't probe for the existence of arbitrary carts.
    const token = readCartCookie(request, CART_COOKIE)
    if (!token)
      return refuse('Your cart is empty.', { status: 400 })

    const cart = await (db as any)
      .selectFrom('carts')
      .where('session_token', '=', token)
      .where('status', '=', 'active')
      .selectAll()
      .executeTakeFirst()

    if (!cart)
      return refuse('Your cart is empty.', { status: 404 })

    const item = await (db as any)
      .selectFrom('cart_items')
      .where('id', '=', itemId)
      .where('cart_id', '=', cart.id)
      .selectAll()
      .executeTakeFirst()

    if (!item)
      return refuse('That item is no longer in your cart.', { status: 404 })

    if (quantity === 0) {
      await (db as any).deleteFrom('cart_items').where('id', '=', item.id).execute()
    }
    else {
      await (db as any)
        .updateTable('cart_items')
        .set({
          quantity,
          total_price: quantity * Number(item.unit_price),
        })
        .where('id', '=', item.id)
        .execute()
    }

    const items = await (db as any)
      .selectFrom('cart_items')
      .where('cart_id', '=', cart.id)
      .selectAll()
      .execute()

    const totalItems = items.reduce((s: number, i: any) => s + Number(i.quantity), 0)
    const subtotal = items.reduce((s: number, i: any) => s + Number(i.total_price || 0), 0)

    await (db as any)
      .updateTable('carts')
      .set({ total_items: totalItems, subtotal, total: subtotal })
      .where('id', '=', cart.id)
      .execute()

    return response.json({ ok: true, total_items: totalItems, subtotal })
  },
})
