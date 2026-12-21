import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { defaultConfig } from '@stacksjs/stx/config'
import { processDirectives } from '@stacksjs/stx/process'
import { click, findChrome, launch, navigate, waitFor } from '@stacksjs/testing/browser'

const dashboard = resolve(import.meta.dir, '../../storage/framework/defaults/resources/components/Dashboard')

test.skipIf(!findChrome())('model lists preserve the controls of the same order when sorting by a non-unique field', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stacks-model-orders-'))
  let server: ReturnType<typeof Bun.serve> | undefined
  let browser: Awaited<ReturnType<typeof launch>> | undefined
  try {
    const fixture = '<!doctype html><html><head><title>Orders</title></head><body><ModelRecordsDashboard model="order" /></body></html>'
    const html = await processDirectives(fixture, {}, join(root, 'Page.stx'), {
      ...defaultConfig,
      root,
      componentsDir: join(dashboard, 'Models'),
      additionalComponentsDirs: [join(dashboard, 'UI'), join(dashboard, 'Skeleton')],
      cache: false,
    }, new Set())
    const columns = [{ name: 'dish', label: 'Dish', type: 'text' }, { name: 'code', label: 'Reference', type: 'text' }]
    const tickets = [{ code: 'a', dish: 'Soup' }, { code: 'b', dish: 'Soup' }]
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname !== '/api/dashboard/models/order')
          return new Response(html, { headers: { 'Content-Type': 'text/html' } })
        const sort = url.searchParams.get('sort') ?? ''
        return Response.json({
          modelName: 'Order', tableName: 'orders', primaryKey: 'code',
          columnMeta: sort ? [{ ...columns[0], label: 'Updated dish' }, columns[1]] : columns,
          rows: sort ? [{ code: 'b', dish: 'Pasta' }, { code: 'c', dish: 'Soup' }] : tickets,
          totalCount: 2, lastPage: 1, sort, sortable: ['dish'], writeCapabilities: { destroy: true },
        })
      },
    })
    browser = await launch()
    const { cdp } = browser
    await navigate(cdp, `http://127.0.0.1:${server.port}/models/order`)
    const target = 'input[aria-label="Select Order b"]'
    await waitFor(() => cdp.evaluate<boolean>(`!!document.querySelector('${target}')`), 5000, { label: 'second order checkbox' })
    await cdp.evaluate(`(() => {
      window.orderCheckbox = document.querySelector('${target}')
      window.orderCheckbox.focus()
      document.querySelector('thead button').click()
    })()`)
    await waitFor(() => cdp.evaluate<boolean>("document.querySelector('tbody').innerText.includes('Pasta')"), 5000)
    expect(await cdp.evaluate(`window.orderCheckbox === document.querySelector('${target}')`)).toBe(true)
    expect(await cdp.evaluate('document.activeElement === window.orderCheckbox')).toBe(true)
    expect(await cdp.evaluate("document.querySelector('thead button').textContent.trim()")).toBe('Updated dish')
    await click(cdp, target)
    expect(await cdp.evaluate("Array.from(document.querySelectorAll('tbody input:checked'), input => input.ariaLabel)")).toEqual(['Select Order b'])
    expect(cdp.errors).toEqual([])
  }
  finally {
    await browser?.close()
    server?.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)
