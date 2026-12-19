import type { RequestInstance } from '@stacksjs/types'
import { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig, resolvedDatabaseConfig } from '@stacksjs/database'
import { products } from '@stacksjs/commerce'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import manufacturerIndex from '../../storage/framework/defaults/app/Actions/Commerce/Product/ManufacturerIndexAction'
import manufacturerStore from '../../storage/framework/defaults/app/Actions/Commerce/Product/ManufacturerStoreAction'
import manufacturerUpdate from '../../storage/framework/defaults/app/Actions/Commerce/Product/ManufacturerUpdateAction'
import productCategoryStore from '../../storage/framework/defaults/app/Actions/Commerce/Product/ProductCategoryStoreAction'
import productCategoryUpdate from '../../storage/framework/defaults/app/Actions/Commerce/Product/ProductCategoryUpdateAction'
import productStore from '../../storage/framework/defaults/app/Actions/Commerce/Product/ProductStoreAction'
import productUnitStore from '../../storage/framework/defaults/app/Actions/Commerce/Product/ProductUnitStoreAction'
import productUnitUpdate from '../../storage/framework/defaults/app/Actions/Commerce/Product/ProductUnitUpdateAction'
import productUpdate from '../../storage/framework/defaults/app/Actions/Commerce/Product/ProductUpdateAction'
import productVariantStore from '../../storage/framework/defaults/app/Actions/Commerce/Product/ProductVariantStoreAction'
import productVariantUpdate from '../../storage/framework/defaults/app/Actions/Commerce/Product/ProductVariantUpdateAction'

const dir = mkdtempSync(join(tmpdir(), 'stacks-product-actions-'))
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
      connections: { sqlite: { database: join(dir, 'product-actions.sqlite'), prefix: '' }, mysql: {}, postgres: {} },
    },
  })
  await db.unsafe(`CREATE TABLE product_units (
    id INTEGER PRIMARY KEY, product_id INTEGER, uuid TEXT, name TEXT, abbreviation TEXT,
    type TEXT, is_default INTEGER DEFAULT 0, updated_at TEXT
  )`).execute()
  await db.unsafe("INSERT INTO product_units (id, type, is_default) VALUES (1, 'weight', 1)").execute()
  await db.unsafe(`CREATE TABLE manufacturers (
    id INTEGER PRIMARY KEY, manufacturer TEXT, uuid TEXT, country TEXT, description TEXT,
    featured INTEGER, created_at TEXT, updated_at TEXT
  )`).execute()
  await db.unsafe(`CREATE TABLE categories (
    id INTEGER PRIMARY KEY, name TEXT, uuid TEXT, slug TEXT, parent_category_id INTEGER, is_active INTEGER,
    display_order INTEGER, updated_at TEXT
  )`).execute()
  await db.unsafe("INSERT INTO categories (id, name, display_order) VALUES (1, 'Books', 1)").execute()
  await db.unsafe("INSERT INTO categories (id, name, parent_category_id, display_order) VALUES (2, 'Stories', 1, 2)").execute()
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

const item = { name: 'Lemon', slug: 'lemon', price: 500, preparationTime: 5 }

test('catalog writes reject malformed or conflicting assignments without reparenting existing records', async () => {
  for (const change of [{ category_id: 1, categoryId: 2 }, { manufacturerId: '1e2' }, { categoryId: false }]) {
    expect((await productStore.handle(request({ ...item, ...change }))).status).toBe(422)
    expect((await productUpdate.handle(request(change))).status).toBe(422)
  }
  for (const change of [{ product_id: 1, productId: 2 }, { productId: '0x1' }, { product_id: 0 }]) {
    expect((await productVariantUpdate.handle(request(change))).status).toBe(422)
    expect((await productUnitStore.handle(request({ ...unit, ...change }))).status).toBe(422)
  }
  expect((await productCategoryUpdate.handle(request({ parentCategoryId: false }, 2))).status).toBe(422)
  expect(await products.categories.fetchById(2)).toMatchObject({ parent_category_id: 1 })
  expect((await productCategoryUpdate.handle(request({ parentCategoryId: null }, 2))).status).toBe(200)
  expect(await products.categories.fetchById(2)).toMatchObject({ parent_category_id: null })
})

test('product preparation is expressed in positive whole minutes', async () => {
  for (const change of [{ preparation_time: 0 }, { preparationTime: 1.5 }, { preparationTime: 1, preparation_time: 2 }])
    expect((await productUpdate.handle(request(change))).status).toBe(422)
  expect(await (await productUpdate.handle(request({ preparationTime: '10' }))).json()).toMatchObject({ preparation_time: 10 })
})

test('category order accepts zero but rejects negative and fractional positions', async () => {
  for (const change of [{ display_order: -1 }, { displayOrder: 1.5 }, { displayOrder: 0, display_order: 2 }]) {
    expect((await productCategoryStore.handle(request({ ...change, name: 'Cup', slug: 'cup' }))).status).toBe(422)
    expect((await productCategoryUpdate.handle(request(change))).status).toBe(422)
  }
  expect(await (await productCategoryUpdate.handle(request({ displayOrder: 0 }))).json()).toMatchObject({ display_order: 0 })
})

test('unavailable products and inactive categories retain explicit false values', async () => {
  const created = await productStore.handle(request({ ...item, isAvailable: 'false' }))
  expect(await created.json()).toMatchObject({ is_available: 0 })
  expect((await productUpdate.handle(request({ is_available: 'sometimes' }))).status).toBe(422)
  expect((await productUpdate.handle(request({ is_available: true, isAvailable: false }))).status).toBe(422)
  const updated = await productCategoryUpdate.handle(request({ is_active: 'off' }))
  expect(await updated.json()).toMatchObject({ is_active: 0 })
  expect((await productCategoryUpdate.handle(request({ is_active: true, isActive: false }))).status).toBe(422)
})

test('manufacturer form flags persist as booleans, including partial edits', async () => {
  const created = await manufacturerStore.handle(request({ manufacturer: 'Factory', country: 'UK', featured: 'on' }))
  const row = await created.json() as { id: number }
  expect(row).toMatchObject({ featured: 1 })
  expect((await manufacturerUpdate.handle(request({ featured: 'maybe' }, row.id))).status).toBe(422)
  const updated = await manufacturerUpdate.handle(request({ featured: 'false' }, row.id))
  expect(await updated.json()).toMatchObject({ featured: 0, manufacturer: 'Factory', country: 'UK' })
})

test('conflicting metadata aliases cannot overwrite saved product details', async () => {
  for (const change of [{ imageUrl: 'a', image_url: 'b' }, { nutritional_info: '{}', nutritionalInfo: null }])
    expect((await productUpdate.handle(request(change))).status).toBe(422)
  expect((await productCategoryUpdate.handle(request({ imageUrl: null, image_url: 'old' }))).status).toBe(422)
})

test('variant status must be one of the catalog states', async () => {
  for (const status of ['unknown', null, false]) {
    expect((await productVariantUpdate.handle(request({ status }))).status).toBe(422)
    expect((await productVariantStore.handle(request({ ...variant, status }))).status).toBe(422)
  }
  expect(await (await productVariantUpdate.handle(request({ status: 'draft' }))).json()).toMatchObject({ status: 'draft' })
})

test('manufacturer pages respect the requested offset and retain product counts', async () => {
  await db.unsafe("INSERT INTO manufacturers (id, manufacturer) VALUES (101, 'A'), (102, 'B'), (103, 'C')").execute()
  await db.unsafe("INSERT INTO products (manufacturer_id, price) VALUES (102, 500)").execute()
  const manufacturers = await products.manufacturers.fetchWithProductCount()
  const position = manufacturers.findIndex(row => row.id === 102) + 1
  const page = await manufacturerIndex.handle(request({ page: String(position), perPage: '1' }))
  expect(await page.json()).toEqual([expect.objectContaining({ id: 102, product_count: 1 })])
})
