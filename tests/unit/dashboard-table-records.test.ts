import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { defaultConfig } from '@stacksjs/stx/config'
import { processDirectives } from '@stacksjs/stx/process'
import { click, findChrome, launch, navigate, waitFor } from '@stacksjs/testing/browser'

const componentsDir = resolve(import.meta.dir, '../../storage/framework/defaults/resources/components/Dashboard/UI')
const fixture = `<!doctype html><html><head><title>Order queue</title></head><body>
<script client>
const tickets = state([{ code: 'one', dish: 'Soup' }, { code: 'two', dish: 'Soup' }])
const fields = state([{ key: 'code', label: 'Ticket' }, { key: 'dish', label: 'Dish' }])
const actions = [{ action: 'view', label: 'View' }]
const selected = state('')
function refresh() {
  tickets.set([{ code: 'two', dish: 'Pasta' }, { code: 'three', dish: 'Soup' }, { code: 'one', dish: 'Soup' }])
  fields.set([{ key: 'dish', label: 'Dish' }, { key: 'code', label: 'Ticket' }])
}
function choose(event) {
  selected.set(event.row.code + ':' + event.row.dish)
}
</script>
<button id="refresh" @click="refresh()">Refresh</button>
<button id="finish" @click="tickets.set(tickets().slice(0, 2))">Finish first ticket</button>
<Table :columns="fields()" :data="tickets()" row-key="code" :column-toggle="true" :row-actions="actions" @row-action="choose" />
<output id="selected">{{ selected() }}</output>
</body></html>`

test.skipIf(!findChrome())('a refreshed dashboard table retains record controls and calls actions with current data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stacks-table-records-'))
  let server: ReturnType<typeof Bun.serve> | undefined
  let browser: Awaited<ReturnType<typeof launch>> | undefined
  try {
    const html = await processDirectives(fixture, {}, join(root, 'Page.stx'), { ...defaultConfig, root, componentsDir, cache: false }, new Set())
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(html, { headers: { 'Content-Type': 'text/html' } }) })
    browser = await launch()
    const { cdp } = browser
    await navigate(cdp, `http://127.0.0.1:${server.port}/`)
    const target = 'tr[data-row-id="two"] button'
    await waitFor(() => cdp.evaluate<boolean>(`!!document.querySelector('${target}')`), 5000, { label: 'the action for ticket two' })
    await cdp.evaluate(`(() => {
      window.ticketAction = document.querySelector('${target}')
      window.ticketAction.focus()
      window.dishCell = window.ticketAction.closest('tr').querySelectorAll('td')[1]
      document.querySelector('#refresh').click()
    })()`)
    await waitFor(() => cdp.evaluate<boolean>(`!!document.querySelector('tr[data-row-id="three"]')`), 5000)
    await cdp.evaluate("document.querySelector('#finish').click()")
    await waitFor(() => cdp.evaluate<boolean>(`!document.querySelector('tr[data-row-id="one"]')`), 5000)
    expect(await cdp.evaluate(`window.ticketAction === document.querySelector('${target}')`)).toBe(true)
    expect(await cdp.evaluate('document.activeElement === window.ticketAction')).toBe(true)
    expect(await cdp.evaluate("window.dishCell === window.ticketAction.closest('tr').querySelector('td')")).toBe(true)
    expect(await cdp.evaluate('window.dishCell.innerText.trim()')).toBe('Pasta')
    await click(cdp, 'button[aria-haspopup="menu"]')
    const menu = '[aria-label="Toggle columns"]'
    await waitFor(() => cdp.evaluate<boolean>(`document.querySelector('${menu} label:last-child')?.innerText.trim() === 'Ticket'`), 5000)
    await click(cdp, `${menu} label:last-child input`)
    await waitFor(() => cdp.evaluate<boolean>("window.ticketAction.closest('tr').querySelectorAll('td').length === 2"), 5000)
    expect(await cdp.evaluate("window.dishCell === window.ticketAction.closest('tr').querySelector('td')")).toBe(true)
    expect(await cdp.evaluate(`window.ticketAction === document.querySelector('${target}')`)).toBe(true)
    await click(cdp, 'button[aria-haspopup="menu"]')
    await click(cdp, target)
    await waitFor(() => cdp.evaluate<boolean>("document.querySelector('#selected').innerText === 'two:Pasta'"), 5000)
    expect(cdp.errors).toEqual([])
  }
  finally {
    await browser?.close()
    server?.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)
