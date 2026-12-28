import { Action } from '@stacksjs/actions/runtime'
import { db, lockRow } from '@stacksjs/database/runtime'
import { refuse, response } from '@stacksjs/router'
import { readCartCookie } from '../../Storefront/CartCookie'
import { cartInteger, refreshCartTotals } from '../../Storefront/CartItems'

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
  notice: (_result: unknown, request: RequestInstance) => Number(request.get('quantity') ?? 1) === 0 ? 'Removed from your cart.' : '',

  async handle(request) {
    const itemId = cartInteger(request.get('item_id'))
    const quantity = cartInteger(request.get('quantity'))
    if (!itemId)
      return refuse('Invalid cart item.', { field: 'item_id' })
    if (quantity == null || quantity > 99)
      return refuse('Enter a whole quantity from 0 to 99.', { field: 'quantity' })

    // HMAC-verified cookie. Tampered tokens look like "no cookie" so
    // an attacker can't probe for the existence of arbitrary carts.
    const token = readCartCookie(request, CART_COOKIE)
    if (!token)
      return refuse('Your cart is empty.', { status: 400 })

    return db.transaction(async (rawTx) => {
      const tx = rawTx as unknown as typeof db
      // Take the same lock as AddToCartAction through the totals update.
      const cart = await lockRow(tx, 'carts', { session_token: token, status: 'active' })

      if (!cart)
        return refuse('Your cart is empty.', { status: 404 })

      const item = await tx
        .selectFrom('cart_items')
        .where('id', '=', itemId)
        .where('cart_id', '=', cart.id)
        .selectAll()
        .executeTakeFirst()

      if (!item)
        return refuse('That item is no longer in your cart.', { status: 404 })

      if (quantity === 0) {
        await tx.deleteFrom('cart_items').where('id', '=', item.id).execute()
      }
      else {
        await tx
          .updateTable('cart_items')
          .set({
            quantity,
            total_price: quantity * Number(item.unit_price),
          })
          .where('id', '=', item.id)
          .execute()
      }

      const totals = await refreshCartTotals(tx, cart.id)
      return response.json({ ok: true, ...totals })
    })
  },
})
