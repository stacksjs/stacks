import type { RequestInstance } from '@stacksjs/types'
import { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig, resolvedDatabaseConfig } from '@stacksjs/database'
import { customers, orders, payments, products } from '@stacksjs/commerce'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import orderStore from '../../storage/framework/defaults/app/Actions/Commerce/OrderStoreAction'
import orderUpdate from '../../storage/framework/defaults/app/Actions/Commerce/OrderUpdateAction'
import customerUpdate from '../../storage/framework/defaults/app/Actions/Commerce/CustomerUpdateAction'
import reviewStore from '../../storage/framework/defaults/app/Actions/Commerce/ReviewStoreAction'
import reviewUpdate from '../../storage/framework/defaults/app/Actions/Commerce/ReviewUpdateAction'
import paymentFetchStats from '../../storage/framework/defaults/app/Actions/Commerce/PaymentFetchStatsAction'
import printDeviceUpdate from '../../storage/framework/defaults/app/Actions/Commerce/PrintDeviceUpdateAction'
import receiptStore from '../../storage/framework/defaults/app/Actions/Commerce/ReceiptStoreAction'
import paymentStore from '../../storage/framework/defaults/app/Actions/Commerce/PaymentStoreAction'
import paymentUpdate from '../../storage/framework/defaults/app/Actions/Commerce/PaymentUpdateAction'

const dir = mkdtempSync(join(tmpdir(), 'stacks-transactions-'))
let release: () => void

beforeAll(async () => {
  const unlock = await acquireDbConfigLock()
  release = unlock
  await ensureDatabaseConfigLoaded()
  const previous = resolvedDatabaseConfig()
  release = () => {
    try {
      initializeDbConfig({ database: { default: previous.driver, connections: previous.connections } })
    }
    finally { unlock() }
  }
  initializeDbConfig({
    app: { env: 'testing' },
    database: {
      default: 'sqlite',
      connections: { sqlite: { database: join(dir, 'transactions.sqlite'), prefix: '' }, mysql: {}, postgres: {} },
    },
  })
  await db.unsafe(`CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER, coupon_id INTEGER, total_amount INTEGER, tax_amount INTEGER, status TEXT, currency TEXT, uuid TEXT, created_at TEXT, updated_at TEXT)`).execute()
  await db.unsafe(`CREATE TABLE customers (id INTEGER PRIMARY KEY, total_spent INTEGER, last_order TEXT, updated_at TEXT)`).execute()
  await db.unsafe("INSERT INTO customers VALUES (1, 500, '2025-01-01', NULL)").execute()
  await db.unsafe(`CREATE TABLE reviews (id INTEGER PRIMARY KEY, rating INTEGER, title TEXT, content TEXT, product_id INTEGER, is_approved INTEGER, updated_at TEXT)`).execute()
  await db.unsafe("INSERT INTO reviews VALUES (1, NULL, NULL, 'Good', 1, 0, NULL)").execute()

  await db.unsafe(`CREATE TABLE payments (
    id INTEGER PRIMARY KEY, order_id INTEGER, customer_id INTEGER, amount INTEGER,
    method TEXT, status TEXT, currency TEXT, reference_number TEXT, card_last_four TEXT,
    transaction_id TEXT, refund_amount INTEGER DEFAULT 0, notes TEXT, uuid TEXT, created_at TEXT, updated_at TEXT
  )`).execute()
  await db.unsafe("INSERT INTO payments (id, amount, status) VALUES (1, 200, 'completed')").execute()
})

afterAll(() => {
  release?.()
  rmSync(dir, { recursive: true, force: true })
})

function request(input: Record<string, unknown>, id = 1): RequestInstance {
  return {
    getParam: () => String(id),
    get: (key: string, fallback?: unknown) => input[key] === undefined ? fallback : input[key],
    only: (keys: string[]) => Object.fromEntries(keys.filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]])),
    validate: async () => {},
  } as unknown as RequestInstance
}

test('payment edits cannot mark a refund or partially apply a refund request', async () => {
  for (const change of [{ status: 'refunded' }, { status: 'partiallyRefunded' }, { refundAmount: 30 }, { refund_amount: 30 }]) {
    expect((await paymentUpdate.handle(request({ ...change, notes: 'changed' }))).status).toBe(422)
    expect((await paymentStore.handle(request({ ...change, amount: 200, method: 'cash' }))).status).toBe(422)
  }
  expect(await payments.fetchById(1)).toMatchObject({ status: 'completed', notes: null })
})

test('payment edits reject explicit empty amounts while other edits leave the amount alone', async () => {
  for (const amount of [null, ''])
    expect((await paymentUpdate.handle(request({ amount }))).status).toBe(422)
  expect((await payments.fetchById(1))?.amount).toBe(200)
})

test('payment writes keep model field names and reject conflicting or malformed payment references', async () => {
  const created = await paymentStore.handle(request({ orderId: 21, customerId: 5, referenceNumber: 'transaction-a', amount: 300, method: 'cash' }))
  const row = await created.json() as { id: number }
  expect(await payments.fetchById(row.id)).toMatchObject({ orderId: 21, customerId: 5, referenceNumber: 'transaction-a' })
  expect((await paymentUpdate.handle(request({ transactionId: 'processor-a' }, row.id))).status).toBe(200)
  for (const change of [{ customer_id: 4, customerId: 5 }, { orderId: [4] }, { order_id: '1e2' }, { transactionId: 'a', transaction_id: 'b' }])
    expect((await paymentUpdate.handle(request({ ...change, notes: 'changed' }, row.id))).status).toBe(422)
  expect(await payments.fetchById(row.id)).toMatchObject({ transactionId: 'processor-a', notes: null })
})

test('order status is canonical on creation and matches the transition rules during edits', async () => {
  const created = await orderStore.handle(request({ status: ' pending ', totalAmount: 1500, currency: 'usd' }))
  const { id } = await created.json() as { id: number }
  expect(await orders.fetchById(id)).toMatchObject({ status: 'PENDING', currency: 'USD' })
  expect((await orderUpdate.handle(request({ status: 'processing' }, id))).status).toBe(200)
  expect((await orderUpdate.handle(request({ status: 'canceled' }, id))).status).toBe(200)
  expect((await orders.fetchById(id))?.status).toBe('CANCELLED')
})

test('malformed order edits leave the entire order intact, including nullable relationships', async () => {
  const created = await orderStore.handle(request({ customerId: 7, status: 'PENDING', totalAmount: 100, taxAmount: 8 }))
  const { id } = await created.json() as { id: number }
  for (const change of [{ status: null }, { currency: 'US' }, { tax_amount: 8, taxAmount: '' }, { totalAmount: null }, { customerId: 4, customer_id: 5 }, { couponId: -2 }])
    expect((await orderUpdate.handle(request({ ...change, total_amount: 200 }, id))).status).toBe(422)
  expect(await orders.fetchById(id)).toMatchObject({ customerId: 7, status: 'PENDING', totalAmount: 100, taxAmount: 8 })
  expect((await orderUpdate.handle(request({ customerId: null }, id))).status).toBe(200)
  expect(await orders.fetchById(id)).toMatchObject({ customerId: null })
  expect((await paymentUpdate.handle(request({ currency: '12!' }))).status).toBe(422)
})

test('customers can clear a last order date without losing their spending total', async () => {
  expect((await customerUpdate.handle(request({ totalSpent: null }))).status).toBe(422)
  expect((await customerUpdate.handle(request({ last_order: '2026-01-01', lastOrder: null }))).status).toBe(422)
  expect((await customerUpdate.handle(request({ lastOrder: null }))).status).toBe(200)
  expect(await customers.fetchById(1)).toMatchObject({ lastOrder: null, totalSpent: 500 })
})

test('moderators cannot erase the last review content, but can replace it with a rating', async () => {
  expect((await reviewUpdate.handle(request({ isApproved: true, content: ' ' }))).status).toBe(422)
  expect(await products.reviews.fetchById(1)).toMatchObject({ content: 'Good', isApproved: 0 })
  expect((await reviewUpdate.handle(request({ rating: 4, content: null }))).status).toBe(200)
  expect((await reviewStore.handle(request({ productId: 1, title: ' ', rating: null }))).status).toBe(422)
})

test('payment statistics use the requested window and reject invalid day counts', async () => {
  await db.unsafe("INSERT INTO payments (amount, status, created_at) VALUES (1500, 'completed', datetime('now', '-10 days'))").execute()
  const seven = await paymentFetchStats.handle(request({ days: '7' }))
  expect(await seven.json()).toMatchObject({ revenue: { total: 0 } })
  const standard = await paymentFetchStats.handle(request({}))
  expect(await standard.json()).toMatchObject({ revenue: { total: 1500 } })
  await db.unsafe("INSERT INTO payments (amount, status, created_at) VALUES (400, 'completed', datetime('now', '-36 hours'))").execute()
  const daily = await paymentFetchStats.handle(request({ days: '1' }))
  expect(await daily.json()).toMatchObject({ revenue: { total: 0, comparison: { difference: -400 } } })
  for (const days of [0, -1, 3.5, '0x20', Number.MAX_SAFE_INTEGER])
    expect((await paymentFetchStats.handle(request({ days }))).status).toBe(422)
})

test('print logs and device edits reject ambiguous device details before writing', async () => {
  expect((await receiptStore.handle(request({ print_device_id: 2, printDeviceId: 3 }))).status).toBe(422)
  expect((await receiptStore.handle(request({ pages: 1.5 }))).status).toBe(422)
  expect((await printDeviceUpdate.handle(request({ macAddress: 'a', mac_address: 'b' }))).status).toBe(422)
})
