import type { RequestInstance } from '@stacksjs/types'
import { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig, resolvedDatabaseConfig } from '@stacksjs/database'
import { coupons, giftCards, tax, waitlists } from '@stacksjs/commerce'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import couponUpdate from '../../storage/framework/defaults/app/Actions/Commerce/CouponUpdateAction'
import giftCardUpdateBalance from '../../storage/framework/defaults/app/Actions/Commerce/GiftCardUpdateBalanceAction'
import couponStore from '../../storage/framework/defaults/app/Actions/Commerce/CouponStoreAction'
import giftCardStore from '../../storage/framework/defaults/app/Actions/Commerce/GiftCardStoreAction'
import giftCardUpdate from '../../storage/framework/defaults/app/Actions/Commerce/GiftCardUpdateAction'
import taxRateStore from '../../storage/framework/defaults/app/Actions/Commerce/TaxRateStoreAction'
import taxRateUpdate from '../../storage/framework/defaults/app/Actions/Commerce/TaxRateUpdateAction'
import waitlistProductStore from '../../storage/framework/defaults/app/Actions/Commerce/WaitlistProductStoreAction'
import waitlistProductUpdate from '../../storage/framework/defaults/app/Actions/Commerce/WaitlistProductUpdateAction'
import waitlistRestaurantUpdate from '../../storage/framework/defaults/app/Actions/Commerce/WaitlistRestaurantUpdateAction'
import waitlistProductStatus from '../../storage/framework/defaults/app/Actions/Commerce/WaitlistProductStatusAction'
import waitlistProductTimeSeries from '../../storage/framework/defaults/app/Actions/Commerce/WaitlistProductTimeSeriesAction'

const dir = mkdtempSync(join(tmpdir(), 'stacks-promotions-'))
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
      connections: { sqlite: { database: join(dir, 'promotions.sqlite'), prefix: '' }, mysql: {}, postgres: {} },
    },
  })
  await db.unsafe(`CREATE TABLE coupons (
    id INTEGER PRIMARY KEY, code TEXT, description TEXT, discount_type TEXT, discount_value REAL,
    start_date TEXT, end_date TEXT, usage_limit INTEGER, updated_at TEXT, uuid TEXT
  )`).execute()
  await db.unsafe("INSERT INTO coupons (id, discount_type, discount_value, start_date, end_date) VALUES (1, 'percentage', 20, '2026-01-01', '2026-01-31')").execute()
  await db.unsafe(`CREATE TABLE gift_cards (
    id INTEGER PRIMARY KEY, initial_balance INTEGER, current_balance INTEGER, status TEXT, is_active INTEGER,
    is_reloadable INTEGER, expiry_date TEXT, last_used_date TEXT, updated_at TEXT, uuid TEXT, code TEXT
  )`).execute()
  await db.unsafe("INSERT INTO gift_cards (id, initial_balance, current_balance, status, is_active) VALUES (1, 500, 200, 'ACTIVE', 1)").execute()
  await db.unsafe(`CREATE TABLE tax_rates (id INTEGER PRIMARY KEY, is_default INTEGER, name TEXT, rate REAL, updated_at TEXT, uuid TEXT)`).execute()
  await db.unsafe("INSERT INTO tax_rates (id, is_default, rate) VALUES (1, 1, 5), (2, 0, 6)").execute()
  await db.unsafe(`CREATE TABLE waitlist_products (
    id INTEGER PRIMARY KEY, status TEXT, quantity INTEGER, notified_at TEXT, purchased_at TEXT, cancelled_at TEXT,
    created_at TEXT, updated_at TEXT, uuid TEXT, source TEXT, product_id INTEGER
  )`).execute()
  await db.unsafe(`CREATE TABLE waitlist_restaurants (
    id INTEGER PRIMARY KEY, status TEXT, party_size INTEGER, queue_position INTEGER, updated_at TEXT, seated_at TEXT
  )`).execute()
  await db.unsafe("INSERT INTO waitlist_restaurants (id, party_size, status) VALUES (1, 2, 'waiting')").execute()
  await db.unsafe(`INSERT INTO waitlist_products (created_at, status) VALUES
    ('2026-03-01 08:00:00', 'waiting'), ('2026-03-01 23:59:59', 'cancelled'), ('2026-03-02 00:00:00', 'waiting')`).execute()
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

test('coupon edits check discounts and date ranges against the persisted half of the pair', async () => {
  for (const change of [{ discount_value: 101 }, { endDate: '2025-12-01' }, { start_date: '2026-02-01' }])
    expect((await couponUpdate.handle(request(change))).status).toBe(422)
  expect(await coupons.fetchById(1)).toMatchObject({ discountValue: 20, endDate: '2026-01-31' })
})

test('balance adjustments require a valid route id even when the body supplies another card', async () => {
  expect((await giftCardUpdateBalance.handle(request({ id: 1, amount: -50 }, 0))).status).toBe(422)
  expect((await giftCards.fetchById(1))?.currentBalance).toBe(200)
})

test('balance adjustments require signed integer amounts without implicit coercion', async () => {
  for (const amount of [true, [1], '-1e2', '0x20'])
    expect((await giftCardUpdateBalance.handle(request({ amount }))).status).toBe(422)
  expect((await giftCardUpdateBalance.handle(request({ amount: '-100' }))).status).toBe(200)
  expect((await giftCards.fetchById(1))?.currentBalance).toBe(100)
})

test('coupons require decimal discounts and whole usage limits, including on edits', async () => {
  const base = { discountType: 'percentage', discountValue: 10 }
  for (const change of [{ discountValue: true }, { discountValue: [4] }, { discountValue: '0x20' }, { discountValue: null }, { usageLimit: 1.5 }, { usage_limit: '0' }]) {
    expect((await couponStore.handle(request({ ...base, ...change }))).status).toBe(422)
    expect((await couponUpdate.handle(request(change))).status).toBe(422)
  }
  expect(await coupons.fetchById(1)).toMatchObject({ usageLimit: null, discountValue: 20 })
})

test('coupon calendar dates must exist and cleared bounds no longer constrain the other date', async () => {
  for (const change of [{ startDate: '2025-02-29' }, { end_date: 'bad-date' }, { start_date: '2026-01-02', startDate: null }]) {
    expect((await couponStore.handle(request({ ...change, discountType: 'percentage', discountValue: 10 }))).status).toBe(422)
    expect((await couponUpdate.handle(request(change))).status).toBe(422)
  }
  const created = await couponStore.handle(request({ discountType: 'percentage', discountValue: 10, endDate: '2028-02-29' }))
  const { id } = await created.json() as { id: number }
  expect((await couponUpdate.handle(request({ endDate: null, startDate: '2028-03-01' }, id))).status).toBe(200)
  expect(await coupons.fetchById(id)).toMatchObject({ endDate: null, startDate: '2028-03-01' })
})

test('gift card writes reject blank balances and preserve omitted amounts', async () => {
  for (const change of [{ initialBalance: null }, { current_balance: '' }, { currentBalance: null, current_balance: 50 }]) {
    expect((await giftCardStore.handle(request({ initialBalance: 500, ...change }))).status).toBe(422)
    expect((await giftCardUpdate.handle(request(change))).status).toBe(422)
  }
  const created = await giftCardStore.handle(request({ initialBalance: 300 }))
  const { id } = await created.json() as { id: number }
  expect((await giftCardUpdate.handle(request({ code: 'updated' }, id))).status).toBe(200)
  expect(await giftCards.fetchById(id)).toMatchObject({ currentBalance: 300, initialBalance: 300 })
})

test('a gift card reloaded past what it was issued with can still be edited', async () => {
  const created = await giftCardStore.handle(request({ initialBalance: 300, isReloadable: true }))
  const { id } = await created.json() as { id: number }
  expect((await giftCardUpdateBalance.handle(request({ amount: 200 }, id))).status).toBe(200)
  expect((await giftCardUpdate.handle(request({ code: 'reloaded' }, id))).status).toBe(200)
  // A form that sends every field back unchanged.
  expect((await giftCardUpdate.handle(request({ code: 'again', initialBalance: 300, currentBalance: 500 }, id))).status).toBe(200)
  expect((await giftCardUpdate.handle(request({ currentBalance: 600 }, id))).status).toBe(422)
  expect(await giftCards.fetchById(id)).toMatchObject({ code: 'again', currentBalance: 500 })
})

test('gift card writes reject ambiguous activation or customer changes', async () => {
  for (const change of [{ isActive: true, is_active: false }, { customerId: [1] }, { customerId: 1, customer_id: 2 }]) {
    expect((await giftCardStore.handle(request({ ...change, initialBalance: 100 }))).status).toBe(422)
    expect((await giftCardUpdate.handle(request(change))).status).toBe(422)
  }
})

test('conflicting default flags cannot replace the default tax rate', async () => {
  const change = { is_default: false, isDefault: true, rate: 9 }
  expect((await taxRateStore.handle(request(change))).status).toBe(422)
  expect((await taxRateUpdate.handle(request(change, 2))).status).toBe(422)
  expect(Number((await tax.fetchById(1))?.isDefault)).toBe(1)
  expect((await tax.fetchById(2))?.rate).toBe(6)
})

test('waitlist transitions store Unix seconds in UTC and keep the original notification time', async () => {
  const response = await waitlistProductStore.handle(request({ status: 'notified', notifiedAt: 1704067200, quantity: 1 }))
  const { id } = await response.json() as { id: number }
  expect((await waitlistProductUpdate.handle(request({ status: 'purchased', purchased_at: 1704153600 }, id))).status).toBe(200)
  expect(await waitlists.products.fetchById(id)).toMatchObject({
    notifiedAt: '2024-01-01 00:00:00',
    purchasedAt: '2024-01-02 00:00:00',
  })
})

test('invalid quantities, party sizes and queue positions cannot partially apply a waitlist transition', async () => {
  expect((await waitlistProductStore.handle(request({ quantity: 1.5 }))).status).toBe(422)
  for (const change of [{ partySize: 1.25 }, { queue_position: -1 }, { party_size: 2, partySize: 4 }])
    expect((await waitlistRestaurantUpdate.handle(request({ status: 'seated', ...change }))).status).toBe(422)
  expect(await waitlists.restaurant.fetchById(1)).toMatchObject({ status: 'waiting', seatedAt: null })
})

test('waitlist reports include the entire final calendar date but respect explicit times', async () => {
  const startDate = '2026-03-01'
  const full = await waitlistProductStatus.handle(request({ startDate, endDate: startDate }))
  expect(await full.json()).toMatchObject({ totalCount: 2, statusCounts: { waiting: 1, cancelled: 1 } })
  const partial = await waitlistProductStatus.handle(request({ startDate, endDate: '2026-03-01T12:00:00Z' }))
  expect(await partial.json()).toMatchObject({ totalCount: 1 })
  expect((await waitlistProductStatus.handle(request({ startDate: '2026-02-29', endDate: startDate }))).status).toBe(422)
})

test('waitlist graphs group SQL timestamps into one data point per calendar day', async () => {
  const graph = await waitlistProductTimeSeries.handle(request({ startDate: '2026-03-01', endDate: '2026-03-01T23:59:59Z' }))
  expect(await graph.json()).toMatchObject({ data: [{ date: '2026-03-01', count: 2 }], totalDays: 1, averageWaitlistsPerDay: 2 })
})
