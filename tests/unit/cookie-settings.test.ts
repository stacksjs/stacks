/** The cookie banner and the button that brings it back, used in a real browser. */
import { expect, test } from 'bun:test'
import { findChrome } from '@stacksjs/testing/browser'
import { withStxPage } from './fixtures/stx-page'

const page = '<main><h1>Shop</h1></main><footer><CookieSettings /></footer><CookieConsent />'

test.skipIf(!findChrome())('a visitor can take back consent they gave', async () => {
  await withStxPage(page, async (cdp) => {
    const waitFor = async (expression: string) => {
      for (let tries = 0; tries < 100 && !await cdp.evaluate(expression); tries++)
        await Bun.sleep(30)
      expect(await cdp.evaluate(expression), expression).toBe(true)
    }
    const region = `document.querySelector('[role="region"]')`
    const press = (label: string) => cdp.evaluate(`(button => { button.focus(); button.click() })([...document.querySelectorAll('button')].find(button => button.checkVisibility() && button.textContent.trim() === '${label}'))`)
    const buttons = () => cdp.evaluate(`[...document.querySelectorAll('button')].filter(button => button.checkVisibility()).map(button => button.textContent.trim())`)
    const stored = () => cdp.evaluate(`JSON.parse(localStorage.getItem('stacks:cookie-consent:v1')).categories.analytics`)
    const shown = `!!${region}?.checkVisibility()`

    // First visit: asked, and closing without an answer is not on offer.
    await waitFor(shown)
    expect(await buttons()).toEqual(['Cookie settings', 'Choose', 'Decline', 'Accept all'])
    await press('Accept all')
    await waitFor(`!${shown}`)
    expect(await stored()).toBe(true)

    // Later: the button reopens it with what was agreed, and takes the reader there.
    await press('Cookie settings')
    await waitFor(shown)
    await waitFor(`document.activeElement === ${region}`)
    expect(await buttons()).toEqual(['Cookie settings', 'Close', 'Save choices', 'Decline', 'Accept all'])
    expect(await cdp.evaluate(`[...document.querySelectorAll('[role="region"] input')].map(input => input.checked)`)).toEqual([true, true, true, true])

    // Closing keeps the decision, and returns to the button.
    await press('Close')
    await waitFor(`!${shown}`)
    expect(await stored()).toBe(true)

    await press('Cookie settings')
    await waitFor(shown)
    await cdp.evaluate(`document.querySelectorAll('[role="region"] input')[2].click()`)
    await press('Save choices')
    await waitFor(`!${shown}`)
    expect(await stored()).toBe(false)
  })
})

test.skipIf(!findChrome())('a visitor who decided before is not asked again', async () => {
  const decision = JSON.stringify({ categories: { necessary: true, preferences: false, analytics: true, marketing: false }, policyVersion: '1.0', decidedAt: '2026-01-01T00:00:00.000Z' })
  await withStxPage(page, async (cdp) => {
    expect(await cdp.evaluate(`!!document.querySelector('[role="region"]')?.checkVisibility()`)).toBe(false)
  }, { before: `localStorage.setItem('stacks:cookie-consent:v1', ${JSON.stringify(decision)})` })
})
