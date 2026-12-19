import { afterAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { refreshDatabase } from '../../../commerce/src/tests/setup'
import { db } from '@stacksjs/database/runtime'
import place from '../../../../defaults/app/Actions/Storefront/PlaceOrderAction'
import * as receipts from '../../../../defaults/app/Mail/OrderConfirmation'
import { cartCookie } from '../../../../defaults/app/Storefront/CartCookie'

const receipt = spyOn(receipts, 'sendOrderConfirmation').mockResolvedValue(undefined)
const previousKey = process.env.APP_KEY
process.env.APP_KEY = 'checkout-conflict-test'
afterAll(() => {
  receipt.mockRestore()
  if (previousKey === undefined)
    delete process.env.APP_KEY
  else
    process.env.APP_KEY = previousKey
})

function request() {
  return { cookies: new Map([['stacks_cart', cartCookie.sign('cart-test')]]) }
}

beforeEach(async () => {
  receipt.mockClear()
  await refreshDatabase()
  await db.insertInto('products').values({ id: 1, name: 'Socks', slug: 'socks', price: 850, inventory_count: 8, is_available: true, preparation_time: 1 }).execute()
  await db.insertInto('carts').values({
    id: 1, session_token: 'cart-test', status: 'active', currency: 'USD', expires_at: '2099-01-01 00:00:00',
    total: 1700, subtotal: 1700, total_items: 2, email: 'test@example.test', shipping_name: 'Tester',
    shipping_address: '123 Street', shipping_city: 'Sample', shipping_state: 'CA', shipping_zip: '12345',
  }).execute()
  await db.insertInto('cart_items').values({
    id: 1, cart_id: 1, quantity: 2, unit_price: 850, total_price: 1700, product_name: 'Socks', product_sku: 'socks',
  }).execute()
})

for (const [field, edit] of Object.entries({
  quantity: 'UPDATE cart_items SET quantity = 4, total_price = 3400',
  product: "UPDATE cart_items SET product_sku = 'hat'",
  price: 'UPDATE cart_items SET unit_price = 900, total_price = 1800',
  removal: 'DELETE FROM cart_items',
  addition: "INSERT INTO cart_items (cart_id, quantity, unit_price, total_price, product_name, product_sku) VALUES (1, 1, 850, 850, 'Socks', 'socks')",
  address: "UPDATE carts SET shipping_address = '456 Street'",
  discount: "UPDATE carts SET discount_code = 'SAVE'",
  status: "UPDATE carts SET status = 'abandoned'",
})) {
  test(`checkout rolls back and allows retry after a concurrent cart edit (${field})`, async () => {
    // Change the cart after pricing but before conversion, without timing a second writer.
    await db.unsafe(`CREATE TRIGGER edit_cart AFTER INSERT ON orders BEGIN ${edit}; END`).execute()
    const shopper = request()
    try {
      expect(await place.handle(shopper as never)).toMatchObject({ status: 409 })
      expect(shopper.cookies.has('stacks_cart')).toBe(true)
      expect(receipt).not.toHaveBeenCalled()
      expect(await db.selectFrom('orders').selectAll().execute()).toHaveLength(0)
      expect(await db.selectFrom('products').selectAll().executeTakeFirst()).toMatchObject({ inventory_count: 8 })
    }
    finally {
      await db.unsafe('DROP TRIGGER edit_cart').execute()
    }
    const placed = await place.handle(shopper as never)
    expect(placed).toMatchObject({ ok: true, subtotal: 1700 })
    expect(await place.handle(request() as never)).toMatchObject({ ok: true, order_id: (placed as any).order_id })
    expect(receipt).toHaveBeenCalledTimes(1)
  })
}
