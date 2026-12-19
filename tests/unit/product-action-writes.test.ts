import type { RequestInstance } from '@stacksjs/types'
import { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } from '@stacksjs/database'
import { products } from '@stacksjs/commerce'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import productStore from '../../storage/framework/defaults/app/Actions/Commerce/Product/ProductStoreAction'
import productUnitStore from '../../storage/framework/defaults/app/Actions/Commerce/Product/ProductUnitStoreAction'
import productUnitUpdate from '../../storage/framework/defaults/app/Actions/Commerce/Product/ProductUnitUpdateAction'
import productUpdate from '../../storage/framework/defaults/app/Actions/Commerce/Product/ProductUpdateAction'
import productVariantStore from '../../storage/framework/defaults/app/Actions/Commerce/Product/ProductVariantStoreAction'
import productVariantUpdate from '../../storage/framework/defaults/app/Actions/Commerce/Product/ProductVariantUpdateAction'

const dir = mkdtempSync(join(tmpdir(), 'stacks-product-actions-'))
let release: () => void

beforeAll(async () => {
  release = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
  initializeDbConfig({
    app: { env: 'testing' },
    database: {
      default: 'sqlite',
      connections: { sqlite: { database: join(dir, 'product-actions.sqlite'), prefix: '' }, mysql: {}, postgres: {} },
    },
  })
  await db.unsafe(`CREATE TABLE product_units (
    id INTEGER PRIMARY KEY, product_id INTEGER, uuid TEXT, name TEXT, abbreviation TEXT,
    type TEXT, is_default INTEGER DEFAULT 0, updated_at TEXT
  )`).execute()
  await db.unsafe("INSERT INTO product_units (id, type, is_default) VALUES (1, 'weight', 1)").execute()
  await db.unsafe(`CREATE TABLE products (
    id INTEGER PRIMARY KEY, uuid TEXT, slug TEXT, name TEXT, price INTEGER, inventory_count INTEGER,
    category_id INTEGER, manufacturer_id INTEGER, preparation_time INTEGER, is_available INTEGER, updated_at TEXT
  )`).execute()
  await db.unsafe('INSERT INTO products (id, price, inventory_count) VALUES (1, 600, 4)').execute()
  await db.unsafe(`CREATE TABLE product_variants (
    id INTEGER PRIMARY KEY, product_id INTEGER, uuid TEXT, variant TEXT, type TEXT, status TEXT,
    price INTEGER, compare_at_price INTEGER, inventory_count INTEGER, updated_at TEXT
  )`).execute()
  await db.unsafe('INSERT INTO product_variants (id, product_id, price, compare_at_price, inventory_count) VALUES (1, 1, 500, 600, 3)').execute()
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

const variant = { productId: 1, variant: 'Small', type: 'size', status: 'active' }

test('partial product edits cannot erase the required price', async () => {
  for (const price of [null, ''])
    expect((await productUpdate.handle(request({ price }))).status).toBe(422)
  expect(await products.items.fetchById(1)).toMatchObject({ price: 600 })
})

test('variant prices use whole minor units and preserve explicit inheritance', async () => {
  for (const fields of [{ price: 1.25 }, { price: '' }, { compare_at_price: -5 }, { compareAtPrice: Number.MAX_SAFE_INTEGER + 1 }, { compareAtPrice: null, compare_at_price: 42 }]) {
    expect((await productVariantStore.handle(request({ ...variant, ...fields }))).status).toBe(422)
    expect((await productVariantUpdate.handle(request(fields))).status).toBe(422)
  }
  expect(await products.variants.fetchById(1)).toMatchObject({ price: 500, compare_at_price: 600 })
  const updated = await productVariantUpdate.handle(request({ price: null, compareAtPrice: 0 }))
  expect(await updated.json()).toMatchObject({ price: null, compare_at_price: 0 })
})

test('stock is bounded in whole units and null explicitly stops tracking', async () => {
  for (const change of [{ inventoryCount: 2_147_483_648 }, { inventory_count: '' }, { inventory_count: 2, inventoryCount: null }, { inventoryCount: -1 }, { inventory_count: 1.5 }]) {
    expect((await productStore.handle(request({ ...change, price: 100, slug: 'new' }))).status).toBe(422)
    expect((await productUpdate.handle(request(change))).status).toBe(422)
    expect((await productVariantStore.handle(request({ ...variant, ...change }))).status).toBe(422)
    expect((await productVariantUpdate.handle(request(change))).status).toBe(422)
  }
  expect(await products.items.fetchById(1)).toMatchObject({ inventory_count: 4 })
  expect(await products.variants.fetchById(1)).toMatchObject({ inventory_count: 3 })
  expect(await (await productVariantUpdate.handle(request({ inventoryCount: null }))).json()).toMatchObject({ inventory_count: null })
  expect(await (await productUpdate.handle(request({ inventoryCount: '0' }))).json()).toMatchObject({ inventory_count: 0 })
})

const unit = { name: 'Gram', abbreviation: 'g', type: 'weight' }

test('false form values never displace the existing default unit', async () => {
  const created = await productUnitStore.handle(request({ ...unit, isDefault: 'false' }))
  const row = await created.json() as { id: number }
  expect(await products.units.fetchById(1)).toMatchObject({ is_default: 1 })
  expect((await productUnitUpdate.handle(request({ is_default: '0' }, row.id))).status).toBe(200)
  expect(await products.units.fetchById(1)).toMatchObject({ is_default: 1 })
  for (const change of [{ isDefault: 'sometimes' }, { is_default: false, isDefault: true }])
    expect((await productUnitUpdate.handle(request(change, row.id))).status).toBe(422)
  expect((await productUnitUpdate.handle(request({ isDefault: 'on' }, row.id))).status).toBe(200)
  expect(await products.units.fetchById(1)).toMatchObject({ is_default: 0 })
})
