import type { RequestInstance } from '@stacksjs/types'
import { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } from '@stacksjs/database'
import { payments } from '@stacksjs/commerce'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import paymentStore from '../../storage/framework/defaults/app/Actions/Commerce/PaymentStoreAction'
import paymentUpdate from '../../storage/framework/defaults/app/Actions/Commerce/PaymentUpdateAction'

const dir = mkdtempSync(join(tmpdir(), 'stacks-transactions-'))
let release: () => void

beforeAll(async () => {
  release = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
  initializeDbConfig({
    app: { env: 'testing' },
    database: {
      default: 'sqlite',
      connections: { sqlite: { database: join(dir, 'transactions.sqlite'), prefix: '' }, mysql: {}, postgres: {} },
    },
  })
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
