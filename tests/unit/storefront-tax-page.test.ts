/**
 * The tax a shopper is charged is on every page that shows a total, in a real
 * browser, from the view server `buddy serve` starts. What the order is
 * charged is storefront-flow.test.ts.
 */
import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { findChrome, launch, navigate } from '@stacksjs/testing/browser'

const root = resolve(import.meta.dir, '../..')
const APP_KEY = 'base64:dGF4LXBhZ2UtdGVzdC1rZXktMDAwMDAwMDAwMDA='
const PAGES = ['/cart', '/checkout/contact', '/checkout/shipping', '/checkout/payment']

function signedCart(): string {
  const child = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
    const { cartCookie } = await import(${JSON.stringify(join(root, 'storage/framework/defaults/app/Storefront/CartCookie.ts'))})
    console.log('signed=' + cartCookie.sign('cart-token-tax'))
  `], { cwd: root, env: { ...process.env, APP_KEY } })
  return /signed=(\S+)/.exec(child.stdout.toString())![1]!
}

test.skipIf(!findChrome())('the cart and each checkout step show the tax and a total that includes it', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'stacks-tax-page-'))
  const file = join(directory, 'storefront.sqlite')
  const db = new Database(file, { create: true })
  db.exec(`
    CREATE TABLE carts (id INTEGER PRIMARY KEY, status TEXT, total_items REAL, session_token TEXT, email TEXT, currency TEXT, checkout_step TEXT, discount_code TEXT,
      shipping_name TEXT, shipping_address TEXT, shipping_city TEXT, shipping_state TEXT, shipping_zip TEXT, shipping_country TEXT);
    CREATE TABLE cart_items (id INTEGER PRIMARY KEY, cart_id INTEGER, product_id INTEGER, quantity REAL, unit_price REAL, total_price REAL, product_name TEXT, product_sku TEXT, product_image TEXT);
    CREATE TABLE products (id INTEGER PRIMARY KEY, slug TEXT, weight_grams INTEGER, category_id INTEGER, price REAL, compare_at_price REAL);
    CREATE TABLE tax_rates (id INTEGER PRIMARY KEY, name TEXT, rate REAL, status TEXT, is_default INTEGER);
    INSERT INTO carts (id, status, total_items, session_token, email, currency, shipping_name, shipping_address, shipping_city, shipping_state, shipping_zip)
      VALUES (1, 'active', 2, 'cart-token-tax', 'ada@example.test', 'USD', 'Ada', '12 Analytical Way', 'London', 'LDN', 'N1 9GU');
    INSERT INTO products (id, slug, price) VALUES (1, 'bowl', 10000);
    INSERT INTO cart_items (cart_id, product_id, quantity, unit_price, total_price, product_name, product_sku) VALUES (1, 1, 2, 10000, 20000, 'Stoneware bowl', 'bowl');
    INSERT INTO tax_rates (name, rate, status, is_default) VALUES ('Elsewhere', 20, 'active', 0), ('Sales tax', 9.5, 'active', 1);
  `)
  db.close()

  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = probe.port!
  probe.stop(true)
  const base = `http://127.0.0.1:${port}`
  const log = Bun.file(join(directory, 'server.log'))
  const server = Bun.spawn([process.execPath, 'storage/framework/core/buddy/src/serve-entry.ts'], {
    cwd: root,
    env: { ...process.env, APP_ENV: 'production', NODE_ENV: 'production', PORT: String(port), PORT_API: '1', APP_URL: base, APP_KEY, APP_MAINTENANCE: 'false', APP_COMING_SOON: 'false', STACKS_DEFAULT_ROUTES: 'storefront', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: file },
    stdout: log,
    stderr: log,
  })
  let browser: Awaited<ReturnType<typeof launch>> | undefined
  try {
    const deadline = Date.now() + 60_000
    while (!await fetch(`${base}/cart`).then(response => response.ok, () => false)) {
      if (server.exitCode !== null || Date.now() > deadline)
        throw new Error(`the view server did not answer:\n${(await log.text()).slice(-3000)}`)
      await Bun.sleep(200)
    }
    browser = await launch()
    const { cdp } = browser
    await cdp.send('Network.setCookie', { name: 'stacks_cart', value: signedCart(), url: base })
    for (const page of PAGES) {
      await navigate(cdp, `${base}${page}`)
      const rows = await cdp.evaluate<Record<string, string>>(`Object.fromEntries([...document.querySelectorAll('.storefront-summary')].flatMap(summary =>
        [...summary.querySelectorAll('dt, p')].map(label => [label.textContent.trim(), label.nextElementSibling?.textContent.trim() ?? ''])))`)
      expect([page, await cdp.evaluate('location.pathname'), rows.Subtotal, rows.Tax, rows.Total]).toEqual([page, page, '$200.00', '$19.00', '$219.00'])
      expect(await cdp.evaluate(`[...document.querySelectorAll('.storefront-summary dt')].find(label => label.textContent.trim() === 'Tax').getBoundingClientRect().height > 0`)).toBe(true)
    }
  }
  finally {
    await browser?.close()
    server.kill('SIGKILL')
    await server.exited
    rmSync(directory, { recursive: true, force: true })
  }
}, 100_000)
