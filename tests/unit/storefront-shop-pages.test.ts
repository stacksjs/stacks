/**
 * The shop, a product, the cart and an order, from the view server `buddy
 * serve` starts, on the tables the models describe.
 *
 * The tables come from the models on purpose. The cart and order pages read
 * `products.weight_grams`, which no model or migration has ever had, and every
 * test that rendered them made its own `products` table with that column in it:
 * green here, "Your cart is empty." for every real shopper.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

const root = resolve(import.meta.dir, '../..')
const APP_KEY = 'base64:c2hvcC1wYWdlcy10ZXN0LWtleS0wMDAwMDAwMDA='
const directory = mkdtempSync(join(tmpdir(), 'stacks-shop-pages-'))
const file = join(directory, 'shop.sqlite')
const log = Bun.file(join(directory, 'server.log'))
let base = ''
let cookie = ''
let server: ReturnType<typeof Bun.spawn> | undefined

const text = (html: string) => html.replace(/<(script|style|head)\b[\s\S]*?<\/\1>/g, '').replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim()
const main = (html: string) => /<main[\s\S]*<\/main>/.exec(html)![0]
const names = (html: string) => [...main(html).matchAll(/<h3[^>]*>([^<]*)<\/h3>/g)].map(match => match[1]!.trim())
const page = async (path: string) => {
  const response = await fetch(`${base}${path}`, { headers: { cookie } })
  return { status: response.status, html: await response.text() }
}

beforeAll(async () => {
  const child = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
    const { buildMigrationPlan, generateSql, loadModels } = await import('bun-query-builder')
    const { cartCookie } = await import('./storage/framework/defaults/app/Storefront/CartCookie.ts')
    const models = {}
    for (const directory of ['', '/commerce'])
      Object.assign(models, await loadModels({ modelsDir: process.cwd() + '/storage/framework/defaults/app/Models' + directory }))
    console.log('RESULT' + JSON.stringify({ sql: generateSql(buildMigrationPlan(models, { dialect: 'sqlite' })), cookie: cartCookie.sign('shop-cart') }))
  `], { cwd: root, env: { ...process.env, APP_KEY, DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: file } })
  const line = child.stdout.toString().split('\n').find(output => output.startsWith('RESULT'))
  if (!line)
    throw new Error(child.stderr.toString())

  const built = JSON.parse(line.slice('RESULT'.length)) as { sql: string[], cookie: string }
  cookie = `stacks_cart=${built.cookie}`

  const db = new Database(file, { create: true })
  for (const statement of built.sql)
    db.run(statement)
  const insert = (table: string, values: Record<string, string | number | null>) =>
    db.run(`INSERT INTO ${table} (${Object.keys(values).join(', ')}) VALUES (${Object.keys(values).map(() => '?').join(', ')})`, Object.values(values))
  const product = (name: string, price: number, more: Record<string, string | number | null> = {}) =>
    insert('products', { uuid: crypto.randomUUID(), name, slug: name.toLowerCase().replaceAll(' ', '-'), price, is_available: 1, inventory_count: 5, preparation_time: 1, ...more })
  product('Stoneware bowl', 1999, { description: 'Thrown by hand. 100% clay.', image_url: '/images/bowl.jpg' })
  product('Linen cloth', 900, { inventory_count: 0 })
  product('Retired mug', 500, { is_available: 0 })
  for (let number = 1; number <= 25; number++)
    product(`Spoon ${String(number).padStart(2, '0')}`, 100 + number)
  insert('carts', { id: 1, uuid: crypto.randomUUID(), status: 'active', session_token: 'shop-cart', total_items: 2, subtotal: 3998, total: 3998, currency: 'USD', expires_at: '2099-01-01 00:00:00' })
  insert('cart_items', { uuid: crypto.randomUUID(), cart_id: 1, quantity: 2, unit_price: 1999, total_price: 3998, product_name: 'Stoneware bowl', product_sku: 'stoneware-bowl' })
  insert('orders', { id: 7, uuid: crypto.randomUUID(), status: 'pending', total_amount: 4498, delivery_fee: 500, currency: 'USD', tracking_token: 'order-key-long-enough', order_type: 'delivery', delivery_address: '12 Analytical Way' })
  insert('order_items', { order_id: 7, product_id: 1, quantity: 2, price: 1999 })
  db.close()

  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = probe.port!
  probe.stop(true)
  base = `http://127.0.0.1:${port}`
  server = Bun.spawn([process.execPath, 'storage/framework/core/buddy/src/serve-entry.ts'], {
    cwd: root,
    env: { ...process.env, APP_ENV: 'production', NODE_ENV: 'production', PORT: String(port), PORT_API: '1', APP_URL: base, APP_KEY, APP_MAINTENANCE: 'false', APP_COMING_SOON: 'false', STACKS_DEFAULT_ROUTES: 'storefront', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: file },
    stdout: log,
    stderr: log,
  })
  const deadline = Date.now() + 60_000

  while (!await fetch(`${base}/products`).then(response => response.ok, () => false)) {
    if (server.exitCode !== null || Date.now() > deadline)
      throw new Error(`the view server did not answer:\n${(await log.text()).slice(-3000)}`)

    await Bun.sleep(200)
  }
}, 90_000)

afterAll(async () => {
  server?.kill('SIGKILL')
  await server?.exited
  rmSync(directory, { recursive: true, force: true })
})

describe('the shop', () => {
  test('lists what is for sale, a page at a time', async () => {
    const first = await page('/products')
    expect(first.status).toBe(200)
    expect(text(main(first.html))).toContain('27 products')
    expect(names(first.html)).toHaveLength(24)
    expect(first.html).not.toContain('Retired mug')
    expect(first.html).toContain('href="/products?page=2"')

    const second = await page('/products?page=2')
    expect(names(second.html)).toEqual(['Spoon 01', 'Linen cloth', 'Stoneware bowl'])
    expect(text(main(second.html))).toMatch(/Sold out Linen cloth/)
    expect(second.html).toContain('href="/products/stoneware-bowl"')
    expect(text(main(second.html))).toContain('$19.99')
    // Past the end is the last page, not an empty one.
    expect(names((await page('/products?page=99')).html)).toHaveLength(3)
  })

  test('searches and sorts, and keeps both from page to page', async () => {
    expect(names((await page('/products?q=STONEWARE')).html)).toEqual(['Stoneware bowl'])
    expect(names((await page('/products?q=by+hand')).html)).toEqual(['Stoneware bowl'])
    // What was typed is text, not a pattern.
    expect(names((await page('/products?q=100%25')).html)).toEqual(['Stoneware bowl'])
    const spoons = await page('/products?q=spoon&sort=price-low')
    expect(names(spoons.html).slice(0, 2)).toEqual(['Spoon 01', 'Spoon 02'])
    expect(spoons.html).toMatch(/href="\/products\?q=spoon&(amp;)?sort=price-low&(amp;)?page=2"/)
    expect(text(main((await page('/products?q=%3Cb%3Enone')).html))).toContain('Nothing matches')
  })

  test('shows one product with a form that adds it', async () => {
    const bowl = await page('/products/stoneware-bowl')
    expect(bowl.status).toBe(200)
    expect(bowl.html).toContain('<title>Stoneware bowl</title>')
    expect(bowl.html).toMatch(/name="description"\s+content="Thrown by hand\. 100% clay\."/)
    expect(text(main(bowl.html))).toContain('Stoneware bowl $19.99 Thrown by hand. 100% clay.')
    expect(main(bowl.html)).toMatch(/<form\s+action="\/api\/cart\/add"\s+method="POST"/)
    expect(main(bowl.html)).toMatch(/name="slug"\s+value="stoneware-bowl"/)
    expect(main(bowl.html)).toMatch(/name="quantity"[^>]*max="5"/)

    const cloth = await page('/products/linen-cloth')
    expect(text(main(cloth.html))).toContain('Sold out')
    expect(main(cloth.html)).not.toContain('/api/cart/add')
  })

  test('answers 404 for a product it does not sell', async () => {
    for (const slug of ['retired-mug', 'no-such-thing']) {
      const missing = await page(`/products/${slug}`)
      expect([slug, missing.status]).toEqual([slug, 404])
      expect(text(main(missing.html))).toContain('Product not found')
    }
  })
})

test('the cart and the order show their lines on the tables an app really has', async () => {
  const cart = text(main((await page('/cart')).html))
  expect(cart).toContain('1 item ready to ship')
  expect(cart).toContain('Stoneware bowl')
  expect(cart).toContain('$39.98')

  const order = text(main((await page('/orders/7?key=order-key-long-enough')).html))
  expect(order).toContain('Order confirmed')
  expect(order).toContain('Stoneware bowl')
  expect(order).toContain('$44.98')
  expect(order).not.toMatch(/Ships in|guaranteed/)

  expect((await log.text()).match(/\[storefront\].*/g) ?? []).toEqual([])
})

test('the storefront links only to pages it ships, and claims only its own shipping rule', async () => {
  const { html } = await page('/products')
  const links = new Set([...html.matchAll(/<a[^>]*\shref="(\/[^"#?]*)/g)].map(match => match[1]!))
  for (const path of links)
    expect([path, (await page(path)).status]).toEqual([path, 200])
  expect(text(html)).toStartWith('Free shipping on orders of $40.00 or more')
  expect(html).not.toMatch(/Vet-formulated|Made in the USA/)
})
