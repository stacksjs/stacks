import assert from 'node:assert/strict'
import { db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } from '@stacksjs/database/runtime'
import { applyTestSchema } from '@stacksjs/testing/schema'
import add from '../../../../defaults/app/Actions/Storefront/AddToCartAction'
import update from '../../../../defaults/app/Actions/Storefront/UpdateCartItemAction'
import { cartCookie } from '../../../../defaults/app/Storefront/CartCookie'

await ensureDatabaseConfigLoaded()
const dialect = process.env.DB_CONNECTION === 'postgres' ? 'postgres' : 'sqlite'
const name = process.env.CART_TEST_DATABASE
assert.ok(name && (dialect === 'postgres' ? process.env.DB_DATABASE === name : process.env.DB_DATABASE_PATH?.endsWith(`${name}.sqlite`)))
initializeDbConfig({
  app: { env: 'test' },
  database: {
    default: dialect,
    connections: {
      sqlite: { database: process.env.DB_DATABASE_PATH },
      postgres: { name: process.env.DB_DATABASE, host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_USERNAME, password: process.env.DB_PASSWORD },
    },
    queryLogging: { enabled: false },
  },
})

function request(fields: Record<string, unknown>) {
  return {
    get: (key: string) => fields[key],
    cookies: new Map([['stacks_cart', cartCookie.sign('cart-test')]]),
  }
}

async function checkTotals(quantity: number, amount: number) {
  const cart = await db.selectFrom('carts').selectAll().executeTakeFirstOrThrow()
  assert.equal(Number(cart.total_items), quantity)
  assert.equal(Number(cart.subtotal), amount)
  assert.equal(Number(cart.total), amount)
}

try {
  const primaryKey = dialect === 'postgres' ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY'
  await applyTestSchema([
    'CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, slug TEXT, price INTEGER, is_available BOOLEAN)',
    'CREATE TABLE carts (id INTEGER PRIMARY KEY, session_token TEXT UNIQUE, status TEXT, total_items INTEGER, subtotal INTEGER, total INTEGER, updated_at TEXT)',
    `CREATE TABLE cart_items (id ${primaryKey}, cart_id INTEGER, product_sku TEXT, product_name TEXT, product_image TEXT, quantity INTEGER, unit_price INTEGER, total_price INTEGER)`,
    "INSERT INTO products VALUES (1, 'Socks', 'socks', 850, TRUE), (2, 'Hat', 'hat', 1200, TRUE)",
    "INSERT INTO carts VALUES (1, 'cart-test', 'active', 0, 0, 0, NULL)",
  ])

  const addSocks = () => add.handle(request({ slug: 'socks' }) as never)
  await Promise.all([addSocks(), addSocks()])
  const lines = await db.selectFrom('cart_items').selectAll().execute()
  assert.equal(lines.length, 1)
  assert.ok(lines[0])
  assert.equal(Number(lines[0].quantity), 2)
  await checkTotals(2, 1700)

  await Promise.all([addSocks(), addSocks()])
  await checkTotals(4, 3400)

  await Promise.all([
    update.handle(request({ item_id: lines[0].id, quantity: 1 }) as never),
    add.handle(request({ slug: 'hat' }) as never),
  ])
  await checkTotals(2, 2050)
}
finally {
  await resetDatabaseConnection()
}
console.log('cart edits OK')
