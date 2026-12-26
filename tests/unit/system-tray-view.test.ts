import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, test } from 'bun:test'
import { click, findChrome, waitFor } from '@stacksjs/testing/browser'
import { installTrayMenu } from '../../storage/framework/defaults/resources/functions/system-tray'
import { withStxPage } from './fixtures/stx-page'

const file = resolve(import.meta.dir, '../../storage/framework/defaults/views/system-tray/index.stx')
const view = readFileSync(file, 'utf8')

describe('installTrayMenu', () => {
  afterEach(() => Reflect.deleteProperty(globalThis, 'craft'))

  test('keeps one listener however often the menu is refreshed, and the disposer removes it', async () => {
    let clicks = 0
    Object.assign(globalThis, { craft: { tray: {
      setTitle: async () => {}, setTooltip: async () => {}, setMenu: async () => {},
      onClickToggleWindow: () => { clicks++; return () => { clicks-- } },
    } } })
    const choose = () => globalThis.dispatchEvent(new CustomEvent('craft:tray:menuAction', { detail: { action: 'open-terminal' } }))
    const heard: string[] = []

    const first = await installTrayMenu([], () => { heard.push('first') })
    await Promise.all([installTrayMenu([], () => { heard.push('second') }), installTrayMenu([], () => { heard.push('third') })])
    choose()
    expect(heard).toEqual(['third'])
    expect(clicks).toBe(1)

    // An old disposer must not take the current menu away.
    first()
    choose()
    expect(heard).toEqual(['third', 'third'])

    const remove = await installTrayMenu([], () => { heard.push('last') })
    remove()
    choose()
    expect(heard).toEqual(['third', 'third'])
    expect(clicks).toBe(0)
  })
})

const craft = `window.craft = { tray: { setTitle: async () => {}, setTooltip: async () => {}, setMenu: async () => {}, onClickToggleWindow: () => () => {} } }`
const choose = (action: string) => `window.dispatchEvent(new CustomEvent('craft:tray:menuAction', { detail: { action: '${action}' } }))`

test.skipIf(!findChrome())('the tray runs a menu choice once after refreshes, and asks before deploying', async () => {
  const actions: Array<{ action: string, confirmed: boolean }> = []
  await withStxPage(view, async (cdp) => {
    await waitFor(() => cdp.evaluate<boolean>("document.querySelector('#project').value === '/code/shop'"), 5000)
    for (let i = 1; i <= 2; i++) {
      await click(cdp, 'button[title="Refresh"]')
      await waitFor(() => actions.filter(({ action }) => action === 'refresh').length === i, 5000)
      await waitFor(() => cdp.evaluate<boolean>("!document.querySelector('.animate-spin')"), 5000)
    }
    await cdp.evaluate(choose('open-terminal::/code/shop'))
    await waitFor(() => actions.some(({ action }) => action === 'open-terminal'), 5000)
    await Bun.sleep(100)
    expect(actions.filter(({ action }) => action === 'open-terminal')).toHaveLength(1)

    await cdp.evaluate(choose('deploy::/code/shop'))
    await waitFor(() => cdp.evaluate<boolean>("document.querySelector('dialog').matches(':modal')"), 5000)
    expect(await cdp.evaluate("document.querySelector('#deploy-title').textContent.trim()")).toBe('Deploy shop?')
    expect(await cdp.evaluate("document.querySelector('dialog').contains(document.activeElement)")).toBe(true)
    await click(cdp, { selector: 'dialog button', text: 'Cancel' })
    await waitFor(() => cdp.evaluate<boolean>("!document.querySelector('dialog').open"), 5000)
    expect(actions.some(({ action }) => action === 'deploy')).toBe(false)

    await cdp.evaluate(choose('deploy::/code/shop'))
    await waitFor(() => cdp.evaluate<boolean>("document.querySelector('dialog').open"), 5000)
    await click(cdp, { selector: 'dialog button', text: 'Deploy' })
    await waitFor(() => actions.some(({ action, confirmed }) => action === 'deploy' && confirmed), 5000)
  }, { file, before: craft, fetch: async (request) => {
    if (request.url.endsWith('/api/tray/projects'))
      return Response.json({ ok: true, projects: ['/code/shop'] })
    actions.push(await request.json() as { action: string, confirmed: boolean })
    return Response.json({ ok: true, message: 'Done' })
  } })
}, 60_000)

test.skipIf(!findChrome())('a project list that fails says so and can be loaded again', async () => {
  let failing = true
  await withStxPage(view, async (cdp) => {
    await waitFor(() => cdp.evaluate<boolean>("document.querySelector('[role=alert]')?.textContent.includes('Host is not allowed')"), 5000)
    failing = false
    await click(cdp, { selector: '[role=alert] button', text: 'Try again' })
    await waitFor(() => cdp.evaluate<boolean>("document.querySelector('#project').value === '/code/shop'"), 5000)
    expect(await cdp.evaluate("!!document.querySelector('[role=alert]')")).toBe(false)
  }, { file, before: craft, allowErrors: true, fetch: () => failing
    ? Response.json({ ok: false, error: 'Host is not allowed' }, { status: 403 })
    : Response.json({ ok: true, projects: ['/code/shop'] }) })
}, 60_000)
