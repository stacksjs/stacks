/**
 * The storefront flow, end to end, on one dialect (stacksjs/stacks#3017).
 *
 * Builds every table from the models, the way `buddy migrate` does on a fresh
 * database, seeds one product, then runs the real actions in the order a
 * shopper does: add to cart, read it, change a quantity, contact, shipping,
 * place the order, review it. The cart cookie travels between them as a
 * browser would carry it. Run by ../storefront-flow.test.ts in its own
 * process per dialect, since database config is process-wide.
 */

import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

const dialect = process.env.DB_CONNECTION
assert(dialect === 'sqlite' || dialect === 'postgres' || dialect === 'mysql')

const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: {
  default: dialect,
  connections: dialect === 'sqlite' ? { sqlite: { database: process.env.DB_DATABASE_PATH } } : {
    [dialect]: { name: process.env.DB_DATABASE, host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_USERNAME, password: process.env.DB_PASSWORD },
  },
  queryLogging: { enabled: false },
} })

const { buildMigrationPlan, generateSql, loadModels } = await import('bun-query-builder')
const modelsRoot = join(import.meta.dir, '../../../storage/framework/defaults/app/Models')
const directories = [modelsRoot, ...readdirSync(modelsRoot, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(modelsRoot, entry.name))]
let models = {}
for (const modelsDir of directories)
  models = { ...models, ...(await loadModels({ modelsDir })) }
const statements = generateSql(buildMigrationPlan(models, { dialect }))

const actions = '../../../storage/framework/defaults/app/Actions/Storefront'
const { default: AddToCart } = await import(`${actions}/AddToCartAction`)
const { default: GetCart } = await import(`${actions}/GetCartAction`)
const { default: UpdateCartItem } = await import(`${actions}/UpdateCartItemAction`)
const { default: CheckoutContact } = await import(`${actions}/CheckoutContactAction`)
const { default: CheckoutShipping } = await import(`${actions}/CheckoutShippingAction`)
const { default: PlaceOrder } = await import(`${actions}/PlaceOrderAction`)
const { default: SubmitReview } = await import(`${actions}/SubmitReviewAction`)

/** The shopper's browser: the cookies the actions set travel to the next request. */
const jar = new Map<string, string>()
function request(input: Record<string, unknown>): any {
  return {
    get: (key: string) => input[key],
    headers: new Headers({ accept: 'application/json' }),
    cookies: {
      get: (name: string) => jar.get(name),
      set: (name: string, value: string) => { jar.set(name, value) },
      delete: (name: string) => { jar.delete(name) },
    },
  }
}

/**
 * What an action answered, as its caller reads it. An action answers with a
 * `Response` it built or with data the router serializes: the checkout steps
 * return data so a browser form can be sent on to the next page (`next`).
 */
async function run(action: { handle: (request: any) => unknown }, input: Record<string, unknown>): Promise<any> {
  const result = await action.handle(request(input))
  if (!(result instanceof Response))
    return result
  const body = await result.json()
  assert(result.status < 400, `${dialect}: ${JSON.stringify(input)} answered ${result.status} ${JSON.stringify(body)}`)
  return body
}

async function one(table: string, column: string, value: unknown): Promise<Record<string, any>> {
  const row = await db.selectFrom(table).selectAll().where(column, '=', value).executeTakeFirst() as Record<string, any> | undefined
  assert(row, `${dialect}: no ${table} row where ${column} = ${value}`)
  return row
}

try {
  for (const statement of statements)
    await db.unsafe(statement).execute()

  await db.insertInto('products').values({
    name: 'Trail Runner', slug: 'trail-runner', price: 12500, is_available: true,
    inventory_count: 10, preparation_time: 1, uuid: crypto.randomUUID(),
  }).execute()

  const added = await run(AddToCart, { slug: 'trail-runner', quantity: 2 })
  assert(jar.has('stacks_cart'), `${dialect}: adding to the cart sets the cart cookie`)

  const cart = await run(GetCart, {})
  assert.equal(cart.items.length, 1, `${dialect}: the cart holds the product`)
  assert.equal(cart.total_items, 2)

  await run(UpdateCartItem, { item_id: cart.items[0].id, quantity: 3 })
  assert.equal(Number((await one('carts', 'id', added.cart_id)).total_items), 3, `${dialect}: the new quantity is stored`)

  await run(CheckoutContact, { email: 'ada@example.test' })
  await run(CheckoutShipping, { shipping_name: 'Ada Lovelace', shipping_address: '12 Analytical Way', shipping_city: 'London', shipping_state: 'LDN', shipping_zip: 'N1 9GU' })

  // Two active rates, one of them the default: only that one is charged, and
  // the page the shopper last saw says the same total as the order.
  const { storefrontCartSummaryAsync, storefrontTaxRates } = await import('../../../storage/framework/defaults/app/Storefront/StorefrontPricing')
  assert.deepEqual(await storefrontTaxRates(db), [], `${dialect}: no tax until the store sets one`)
  for (const [name, rate, isDefault] of [['Elsewhere', 20, false], ['Sales tax', 9.5, true]] as const)
    await db.insertInto('tax_rates').values({ name, rate, type: 'Sales Tax', country: 'US', region: 'North America', status: 'active', is_default: isDefault, uuid: crypto.randomUUID() } as never).execute()
  await db.insertInto('discounts').values({ uuid: crypto.randomUUID(), title: 'Welcome', code: 'Welcome10', type: 'percentage', value: 10, usage_count: 0, is_active: true } as never).execute()
  await db.insertInto('discounts').values({ uuid: crypto.randomUUID(), title: 'Somebody else', code: 'OTHER', type: 'percentage', value: 50, usage_count: 0, is_active: true } as never).execute()
  const { discounts } = await import('@stacksjs/commerce')
  assert.deepEqual((await discounts.fetchRules({ codes: ['welcome10'] })).map(rule => rule.code), ['Welcome10'], `${dialect}: a code is found whatever its case`)
  await db.updateTable('carts').set({ discount_code: 'Welcome10' } as never).where('id', '=', added.cart_id).execute()
  const shown = await storefrontCartSummaryAsync(db, added.cart_id, 'USD')

  const placed = await run(PlaceOrder, {})
  // 3 x $125.00 less 10% is $337.50, and 9.5% of that is $32.06.
  assert.equal(placed.tax, 3206, `${dialect}: the default rate, on the discounted goods`)
  assert.equal(placed.total, 33750 + 3206)
  assert.equal(shown?.total, placed.total, `${dialect}: the page showed what was charged`)
  const order = await one('orders', 'id', placed.order_id)
  assert.equal(Number(order.total_amount), placed.total, `${dialect}: the order's total`)
  assert.equal(Number(order.tax_amount), 3206, `${dialect}: the order records its tax`)
  assert.equal(Number((await one('order_items', 'order_id', order.id)).quantity), 3, `${dialect}: the order line`)
  assert.equal(Number((await one('products', 'slug', 'trail-runner')).inventory_count), 7, `${dialect}: stock is taken`)
  assert.equal((await one('customers', 'email', 'ada@example.test')).name, 'Ada Lovelace', `${dialect}: the customer`)
  assert.equal((await one('carts', 'id', added.cart_id)).status, 'converted', `${dialect}: the cart is closed`)
  assert(!jar.has('stacks_cart'), `${dialect}: placing the order clears the cart cookie`)

  await run(SubmitReview, { order_id: order.id, key: placed.key, product_slug: 'trail-runner', rating: 5, title: 'Light and quick', content: 'Ran a half marathon in them the first week.', email: 'ada@example.test' })
  const review = await one('reviews', 'order_id', order.id)
  assert.equal(Number(review.rating), 5, `${dialect}: the review`)
  assert.equal(Boolean(review.is_verified_purchase), true, `${dialect}: a verified purchase`)
  assert.equal(Boolean(review.is_approved), false, `${dialect}: awaiting moderation`)

  // Every catalog and content list asks the database for its page.
  await db.insertInto('products').values({ name: 'Road Racer', slug: 'road-racer', price: 9900, is_available: true, inventory_count: 1, preparation_time: 1, uuid: crypto.randomUUID() } as never).execute()
  const actions = join(import.meta.dir, '../../../storage/framework/defaults/app/Actions')
  const lists = ['Commerce/Coupon', 'Commerce/Customer', 'Commerce/GiftCard', 'Commerce/Payment', 'Commerce/PrintDevice', 'Commerce/Receipt', 'Commerce/Review', 'Commerce/TaxRate', 'Commerce/WaitlistProduct', 'Commerce/WaitlistRestaurant', 'Commerce/Product/Manufacturer', 'Commerce/Product/ProductCategory', 'Commerce/Product/ProductUnit', 'Commerce/Product/ProductVariant', 'Commerce/Product/Product', 'Cms/Post', 'Cms/Page']
  for (const list of lists) {
    const { default: action } = await import(join(actions, `${list}IndexAction.ts`))
    const rows = await run(action, { perPage: 1 })
    assert(Array.isArray(rows) && rows.length <= 1, `${dialect}: ${list} answers one page`)
  }
  const { default: ProductIndex } = await import(join(actions, 'Commerce/Product/ProductIndexAction.ts'))
  const pages = await Promise.all([1, 2, 3].map(page => run(ProductIndex, { perPage: 1, page })))
  assert.deepEqual(pages.map(rows => rows.map((row: any) => row.slug)), [['trail-runner'], ['road-racer'], []], `${dialect}: pages in order, with nothing repeated`)

  console.log(`storefront flow OK on ${dialect}`)
}
finally { resetDatabaseConnection() }
