import { afterAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { refreshDatabase } from '../../../commerce/src/tests/setup'
import { db } from '@stacksjs/database/runtime'
import { registerPersistentQueryHooks } from '@stacksjs/query-builder'
import * as receipts from '../../../../defaults/app/Mail/OrderConfirmation'
import add from '../../../../defaults/app/Actions/Storefront/AddToCartAction'
import place from '../../../../defaults/app/Actions/Storefront/PlaceOrderAction'
import contact from '../../../../defaults/app/Actions/Storefront/CheckoutContactAction'
import shipping from '../../../../defaults/app/Actions/Storefront/CheckoutShippingAction'
import update from '../../../../defaults/app/Actions/Storefront/UpdateCartItemAction'
import getCart from '../../../../defaults/app/Actions/Storefront/GetCartAction'
import { cartCookie } from '../../../../defaults/app/Storefront/CartCookie'

const receipt = spyOn(receipts, 'sendOrderConfirmation').mockResolvedValue(undefined)
const previousKey = process.env.APP_KEY
process.env.APP_KEY = 'storefront-fixture'
afterAll(() => {
  receipt.mockRestore()
  if (previousKey === undefined)
    delete process.env.APP_KEY
  else
    process.env.APP_KEY = previousKey
})

const database = db as any
function request(fields: Record<string, unknown> = {}) {
  return {
    get: (key: string) => fields[key],
    cookies: new Map([['stacks_cart', cartCookie.sign('cart-test')]]),
  }
}

beforeEach(async () => {
  await refreshDatabase()
  await database.insertInto('products').values({ id: 1, name: 'Socks', slug: 'socks', price: 850, is_available: true, preparation_time: 1 }).execute()
  await database.insertInto('carts').values({
    id: 1, session_token: 'cart-test', status: 'active', currency: 'USD', expires_at: '2099-01-01 00:00:00',
    total: 1700, subtotal: 1700, total_items: 2, email: 'test@example.test', shipping_name: 'Tester',
    shipping_address: '123 Street', shipping_city: 'Sample', shipping_state: 'CA', shipping_zip: '12345',
  }).execute()
  await database.insertInto('cart_items').values({
    id: 1, cart_id: 1, quantity: 2, unit_price: 850, total_price: 1700, product_name: 'Socks', product_sku: 'socks',
  }).execute()
})

async function drawer() {
  const response = await getCart.handle(request() as never) as Response
  return response.json()
}

test('only an explicit zero removes an item', async () => {
  for (const quantity of ['', ' ', -1, 0.5, undefined, null, false, [], '100']) {
    const result = await update.handle(request({ item_id: 1, quantity }) as never) as Response
    expect(result.status).toBe(422)
    expect(await drawer()).toMatchObject({ total_items: 2, subtotal: 1700 })
  }
  await update.handle(request({ item_id: 1, quantity: '0' }) as never)
  expect(await drawer()).toMatchObject({ items: [], total_items: 0, subtotal: 0 })
})

test('a totals failure leaves the shopper’s line intact', async () => {
  await database.unsafe("CREATE TRIGGER reject_totals BEFORE UPDATE OF subtotal ON carts BEGIN SELECT RAISE(ABORT, 'totals unavailable'); END").execute()
  try {
    await expect(update.handle(request({ item_id: 1, quantity: 0 }) as never)).rejects.toThrow()
    expect(await drawer()).toMatchObject({ items: [{ qty: 2 }] })
  }
  finally {
    await database.unsafe('DROP TRIGGER reject_totals').execute()
  }
})

test('a failed first add leaves no empty cart or cookie', async () => {
  const first = request({ slug: 'socks' })
  first.cookies.clear()
  await database.unsafe("CREATE TRIGGER reject_line BEFORE INSERT ON cart_items BEGIN SELECT RAISE(ABORT, 'item unavailable'); END").execute()
  try {
    await expect(add.handle(first as never)).rejects.toThrow()
    expect(first.cookies.size).toBe(0)
    expect(await database.selectFrom('carts').selectAll().execute()).toHaveLength(1)
  }
  finally {
    await database.unsafe('DROP TRIGGER reject_line').execute()
  }
})

test('failure to close the cart rolls back the order', async () => {
  await database.unsafe("CREATE TRIGGER reject_conversion BEFORE UPDATE OF status ON carts BEGIN SELECT RAISE(ABORT, 'conversion failed'); END").execute()
  try {
    await expect(place.handle(request() as never)).rejects.toThrow()
    expect(await database.selectFrom('orders').selectAll().execute()).toHaveLength(0)
  }
  finally {
    await database.unsafe('DROP TRIGGER reject_conversion').execute()
  }
})

for (const [scenario, trigger] of [
  ['ignored', 'BEFORE UPDATE OF status ON carts BEGIN SELECT RAISE(IGNORE); END'],
  ['partial', "AFTER UPDATE OF status ON carts WHEN NEW.status = 'converted' BEGIN UPDATE carts SET status = 'active' WHERE id = NEW.id; END"],
]) {
  test(`an order cannot commit after a cart conversion is ${scenario}`, async () => {
    await database.unsafe(`CREATE TRIGGER reject_conversion ${trigger}`).execute()
    try {
      expect(await place.handle(request() as never)).toMatchObject({ status: 409 })
      expect(await database.selectFrom('orders').selectAll().execute()).toHaveLength(0)
      expect(await drawer()).toMatchObject({ total_items: 2 })
    }
    finally {
      await database.unsafe('DROP TRIGGER reject_conversion').execute()
    }
  })
}

test('a discount exhausted during placement rolls the order back and keeps the cart', async () => {
  await database.insertInto('discounts').values({ title: 'Final sale', type: 'percentage', value: 10, is_active: true, usage_limit: 1, usage_count: 0 }).execute()
  await database.unsafe('CREATE TRIGGER exhaust_discount AFTER INSERT ON orders BEGIN UPDATE discounts SET usage_count = 1; END').execute()
  try {
    const result = await place.handle(request() as never)
    expect(result).toMatchObject({ status: 409 })
    expect(await database.selectFrom('orders').selectAll().execute()).toHaveLength(0)
    expect(await drawer()).toMatchObject({ total_items: 2 })
  }
  finally {
    await database.unsafe('DROP TRIGGER exhaust_discount').execute()
  }
})

test('a catalog price change refreshes the cart for review before ordering', async () => {
  await database.updateTable('products').set({ price: 2500 }).where('id', '=', 1).execute()
  expect(await place.handle(request() as never)).toMatchObject({ status: 409 })
  expect(await drawer()).toMatchObject({ subtotal: 5000, items: [{ price: 2500, lineTotal: 5000 }] })
  expect(await place.handle(request() as never)).toMatchObject({ ok: true, total: 5000, shipping: 0 })
})

for (const [scenario, edit, expectedPrice] of [
  ['converted cart', "UPDATE carts SET status = 'converted'", 850],
  ['newer line price', 'UPDATE cart_items SET unit_price = 900, total_price = 1800', 900],
] as const) {
  test(`price refresh leaves a ${scenario} intact`, async () => {
    await database.updateTable('products').set({ price: 2500 }).where('id', '=', 1).execute()
    // Interleave the other writer after checkout reads the catalog, before it can reprice.
    const stop = registerPersistentQueryHooks({
      onQueryEnd(event) {
        if (event.kind === 'select' && event.sql.includes('products'))
          database.unsafe(edit).execute()
      },
    })
    try {
      expect(await place.handle(request() as never)).toMatchObject({ status: 409 })
    }
    finally {
      stop()
    }
    expect(await database.selectFrom('cart_items').selectAll().executeTakeFirst()).toMatchObject({
      unit_price: expectedPrice, total_price: expectedPrice * 2,
    })
  })
}

test('a rejected discount code does not register a customer', async () => {
  await database.updateTable('carts').set({ discount_code: 'EXPIRED' }).where('id', '=', 1).execute()
  expect(await place.handle(request() as never)).toMatchObject({ status: 409 })
  expect(await database.selectFrom('customers').selectAll().execute()).toHaveLength(0)
})

test('checkout refuses orders with missing shipping fields even after contact was saved', async () => {
  await database.updateTable('carts').set({ shipping_city: ' ' }).where('id', '=', 1).execute()
  expect(await place.handle(request() as never)).toMatchObject({ status: 422 })
  expect(await drawer()).toMatchObject({ total_items: 2 })
})

test('malformed adds and additions beyond the line limit leave the requested quantity unchanged', async () => {
  for (const quantity of [0, ' ', 1.5, -1, 98]) {
    expect(await add.handle(request({ slug: 'socks', quantity }) as never)).toMatchObject({ status: 422 })
  }
  expect(await drawer()).toMatchObject({ total_items: 2 })
  expect(await add.handle(request({ slug: 'socks' }) as never)).toMatchObject({ ok: true })
  expect(await drawer()).toMatchObject({ total_items: 3, subtotal: 2550 })
})

test('drawer totals use line quantities and unit prices when cached amounts are stale', async () => {
  await database.updateTable('carts').set({ total_items: 10, subtotal: 0 }).where('id', '=', 1).execute()
  await database.updateTable('cart_items').set({ total_price: 800 }).where('id', '=', 1).execute()
  expect(await drawer()).toMatchObject({
    items: [{ qty: 2, lineTotal: 1700, lineTotalLabel: '$17.00' }],
    total_items: 2, subtotal: 1700, subtotalLabel: '$17.00',
  })
})

test('direct checkout contact calls reject an incomplete email address', async () => {
  for (const email of ['tester@', 'bad @example.test', ['test@example.test']])
    expect(await contact.handle(request({ email }) as never)).toMatchObject({ status: 422 })
  expect(await contact.handle(request({ email: ' TEST@example.test ' }) as never)).toMatchObject({ ok: true })
})

test('invalid shipping fields identify the error and preserve the previous postal code', async () => {
  const address = { shipping_name: 'Ada', shipping_address: '42 Way', shipping_city: 'Town', shipping_state: 'CA', shipping_zip: '01234' }
  for (const patch of [{ shipping_zip: '0'.repeat(21) }, { shipping_city: {} }, { shipping_state: ' ' }]) {
    const result = await shipping.handle(request({ ...address, ...patch }) as never) as Response
    expect(result.status).toBe(422)
    expect((await result.json()).errors).toHaveProperty(Object.keys(patch)[0])
  }
  expect(await database.selectFrom('carts').selectAll().executeTakeFirst()).toMatchObject({ shipping_zip: '12345' })
  expect(await shipping.handle(request(address) as never)).toMatchObject({ ok: true })
})
