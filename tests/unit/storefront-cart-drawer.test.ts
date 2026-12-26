/** The header's cart badge and the slide-in cart, used together in a real browser. */
import { expect, test } from 'bun:test'
import { findChrome } from '@stacksjs/testing/browser'
import { renderStx, withStxPage } from './fixtures/stx-page'

test('the header paints the count it is given, and hides an empty one', async () => {
  // The element that hides must not set a display of its own, which would win.
  expect(await renderStx('<Header :cartCount="0" />')).not.toMatch(/<span data-stx-cart-count[^>]*class=/)
  const badge = async (count: number) => /<span\s+data-stx-cart-count[^>]*>/.exec(await renderStx(`<Header :cartCount="${count}" />`))![0]
  expect(await badge(2)).not.toMatch(/\shidden(?=[\s>])/)
  expect(await badge(0)).toMatch(/\shidden(?=[\s>])/)
})

test('a page beside them keeps its own items, count and subtotal', async () => {
  // stx leaves an expression to the browser when a client state on the page has its name.
  const html = await renderStx(`<script server>
const items = ['bowl', 'mug']
const count = 2
const subtotalLabel = '$12.00'
</script>
<Header :cartCount="2" /><p id="page">{{ items.length }} items, {{ count }}, {{ subtotalLabel }}</p><CartDrawer />`)
  expect(html).toContain('2 items, 2, $12.00')
})

test.skipIf(!findChrome())('adding an item updates the badge and opens a cart that holds the focus until it closes', async () => {
  let quantity = 0
  await withStxPage(`<Header :cartCount="0" /><main><form action="/api/cart/add" method="POST"><input type="hidden" name="slug" value="bowl"><button type="submit" data-stx-add-to-cart>Add</button></form></main><CartDrawer />`, async (cdp) => {
    const badge = () => cdp.evaluate(`(badge => badge.checkVisibility() ? badge.textContent.trim() : 'hidden')(document.querySelector('[data-stx-cart-count]'))`)
    const cartLink = () => cdp.evaluate(`document.querySelector('a[href="/cart"]').getAttribute('aria-label')`)
    const waitFor = async (expression: string) => {
      for (let tries = 0; tries < 100 && !await cdp.evaluate(expression); tries++)
        await Bun.sleep(30)
      expect(await cdp.evaluate(expression), expression).toBe(true)
    }
    const press = async (key: string, code: number) => {
      for (const type of ['keyDown', 'keyUp'])
        await cdp.send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code })
    }

    expect([await badge(), await cartLink()]).toEqual(['hidden', 'View cart'])

    // Closed: tabbing through the page never lands in it.
    for (let tab = 0; tab < 8; tab++) {
      await press('Tab', 9)
      expect(await cdp.evaluate(`!!document.activeElement.closest('[data-stx-cart-drawer]')`)).toBe(false)
    }

    await cdp.evaluate(`(button => { button.focus(); button.click() })(document.querySelector('[data-stx-add-to-cart]'))`)
    await waitFor(`document.querySelector('[data-stx-cart-drawer]').matches(':modal')`)
    expect([await badge(), await cartLink()]).toEqual(['1', 'View cart, 1 item'])
    expect(await cdp.evaluate(`document.querySelector('[data-stx-cart-subtotal]').textContent`)).toBe('$12.00')

    // Open: nothing on the page behind it can be reached.
    for (let tab = 0; tab < 10; tab++) {
      await press('Tab', 9)
      expect(await cdp.evaluate(`!!document.activeElement.closest('header:not([data-stx-cart-drawer] *), main')`)).toBe(false)
    }

    await press('Escape', 27)
    await waitFor(`!document.querySelector('[data-stx-cart-drawer]').open`)
    expect(await cdp.evaluate(`document.activeElement.hasAttribute('data-stx-add-to-cart')`)).toBe(true)
    // The page scrolls again once the dialog's close event has run.
    await waitFor(`document.body.style.overflow === ''`)

    // It opens again, and a click beside the panel closes it.
    await cdp.evaluate(`document.querySelector('[data-stx-add-to-cart]').click()`)
    await waitFor(`document.querySelector('[data-stx-cart-drawer]').open`)
    expect(await badge()).toBe('2')
    for (const type of ['mousePressed', 'mouseReleased'])
      await cdp.send('Input.dispatchMouseEvent', { type, x: 20, y: 300, button: 'left', clickCount: 1 })
    await waitFor(`!document.querySelector('[data-stx-cart-drawer]').open`)
  }, {
    fetch: (request) => {
      if (request.method === 'POST') {
        quantity++
        return Response.json({ ok: true })
      }
      return Response.json({
        items: quantity ? [{ slug: 'bowl', name: 'Stoneware bowl', image: '', qty: quantity, priceLabel: '$12.00', lineTotalLabel: `$${12 * quantity}.00` }] : [],
        total_items: quantity,
        subtotalLabel: `$${12 * quantity}.00`,
      })
    },
  })
}, 60_000)
