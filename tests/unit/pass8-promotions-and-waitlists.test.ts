import type { RequestInstance } from '@stacksjs/types'
import { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } from '@stacksjs/database'
import { coupons, giftCards } from '@stacksjs/commerce'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import couponUpdate from '../../storage/framework/defaults/app/Actions/Commerce/CouponUpdateAction'
import giftCardUpdateBalance from '../../storage/framework/defaults/app/Actions/Commerce/GiftCardUpdateBalanceAction'

const dir = mkdtempSync(join(tmpdir(), 'stacks-promotions-'))
let release: () => void

beforeAll(async () => {
  release = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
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
