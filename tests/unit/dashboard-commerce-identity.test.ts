import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { defaultConfig } from '@stacksjs/stx/config'
import { processDirectives } from '@stacksjs/stx/process'
import { click, findChrome, launch, navigate, waitFor } from '@stacksjs/testing/browser'
import { buildSalesAnalytics } from '../../storage/framework/defaults/app/Actions/Dashboard/Analytics/sales-analytics'

const dashboard = resolve(import.meta.dir, '../../storage/framework/defaults/resources/components/Dashboard')

type DashboardBrowser = Awaited<ReturnType<typeof launch>>

async function verifyDashboard(fixture: string, verify: (cdp: DashboardBrowser['cdp']) => Promise<void>, sales?: () => ReturnType<typeof buildSalesAnalytics>) {
  const root = await mkdtemp(join(tmpdir(), 'stacks-dashboard-records-'))
  let server: ReturnType<typeof Bun.serve> | undefined
  let browser: DashboardBrowser | undefined
  try {
    const html = await processDirectives(fixture, {}, join(root, 'Page.stx'), {
      ...defaultConfig,
      root,
      componentsDir: join(dashboard, 'Jobs'),
      additionalComponentsDirs: [join(dashboard, 'UI'), join(dashboard, 'Skeleton'), join(dashboard, 'Commerce/Delivery'), join(dashboard, 'Analytics')],
      cache: false,
    }, new Set())
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: request => sales && new URL(request.url).pathname === '/api/dashboard/analytics/sales'
        ? Response.json(sales())
        : new Response(html, { headers: { 'Content-Type': 'text/html' } }),
    })
    browser = await launch()
    const { cdp } = browser
    await navigate(cdp, `http://127.0.0.1:${server.port}/jobs`)
    await verify(cdp)
    expect(cdp.errors).toEqual([])
  }
  finally {
    await browser?.close()
    server?.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}

test.skipIf(!findChrome())('retry stays attached to the focused failed job as the queue refreshes', async () => {
  const fixture = `<!doctype html><html><head><title>Jobs</title></head><body>
    <script client>
      const jobs = state([])
      const retried = state('')
      function refresh() {
        jobs.set(['failed-2', 'failed-3'].map(id => ({ id, name: 'Transfer', status: 'failed', attempts: 1 })))
      }
      onMount(() => jobs.set(['failed-1', 'failed-2'].map(id => ({ id, name: 'Transfer', status: 'failed', attempts: 1 }))))
    </script>
    <button id="refresh" @click="refresh()">Refresh</button>
    <JobTable :jobs="jobs" @retry="retried.set($event)" />
    <output>{{ retried() }}</output>
  </body></html>`
  await verifyDashboard(fixture, async (cdp) => {
    await waitFor(() => cdp.evaluate<boolean>("!!document.querySelector('tbody tr:nth-child(2) button')"), 5000)
    await cdp.evaluate(`(() => {
      window.retryTransfer = document.querySelector('tbody tr:nth-child(2) button')
      window.retryTransfer.focus()
      document.querySelector('#refresh').click()
    })()`)
    await waitFor(() => cdp.evaluate<boolean>("document.querySelector('tbody').innerText.includes('failed-3')"), 5000)
    expect(await cdp.evaluate("document.querySelector('tbody tr:first-child button') === window.retryTransfer")).toBe(true)
    expect(await cdp.evaluate('document.activeElement === window.retryTransfer')).toBe(true)
    await click(cdp, 'tbody tr:first-child button')
    expect(await cdp.evaluate("document.querySelector('output').textContent.trim()")).toBe('failed-2')
  })
}, 60_000)

test.skipIf(!findChrome())('delivery pagination keeps both gaps and moves the selected page', async () => {
  const fixture = `<!doctype html><html><head><title>Delivery</title></head><body>
    <script client>
      const page = state(10)
    </script>
    <DeliveryPagination :current-page="page" :total-items="200" @select="page.set($event)" />
  </body></html>`
  await verifyDashboard(fixture, async (cdp) => {
    const numbers = "Array.from(document.querySelectorAll('nav button'), node => node.textContent.trim()).filter(Boolean)"
    const gaps = "Array.from(document.querySelectorAll('nav span')).filter(node => node.textContent.trim() === '...').length"
    await waitFor(() => cdp.evaluate<boolean>("!!document.querySelector('nav [aria-current=page]')"), 5000)
    expect(await cdp.evaluate(numbers)).toEqual(['1', '8', '9', '10', '11', '12', '20'])
    expect(await cdp.evaluate(gaps)).toBe(2)
    await click(cdp, { selector: 'nav button', text: '11' })
    await waitFor(() => cdp.evaluate<boolean>("document.querySelector('nav [aria-current=page]')?.textContent.trim() === '11'"), 5000)
    expect(await cdp.evaluate(numbers)).toEqual(['1', '9', '10', '11', '12', '13', '20'])
    expect(await cdp.evaluate(gaps)).toBe(2)
  })
}, 60_000)

test.skipIf(!findChrome())('sales refresh separates identically labelled payment methods and currencies', async () => {
  const fixture = '<!doctype html><html><head><title>Sales</title></head><body><SalesAnalytics /></body></html>'
  const now = new Date('2026-07-29T12:00:00.000Z')
  const payment = { method: 'creditCard', status: 'completed', amount: 100, refundAmount: 0, currency: 'USD', createdAt: now.toISOString() }
  const payments = [payment, { ...payment, method: 'credit_card', amount: 200 }, { ...payment, currency: 'EUR', amount: 300 }]
  await verifyDashboard(fixture, async (cdp) => {
    const rows = "Array.from(document.querySelectorAll('tbody tr')).filter(row => row.innerText.includes('Credit Card'))"
    await waitFor(() => cdp.evaluate<boolean>(`${rows}.length === 3`), 5000)
    await cdp.evaluate(`window.retainedRows = ${rows}.filter(row => row.innerText.includes('USD'))`)
    expect(await cdp.evaluate('window.retainedRows.length')).toBe(2)
    payments.pop()
    await click(cdp, { selector: 'button', text: 'Refresh' })
    await waitFor(() => cdp.evaluate<boolean>(`${rows}.length === 2`), 5000)
    expect(await cdp.evaluate(`window.retainedRows.every(row => ${rows}.includes(row))`)).toBe(true)
  }, () => buildSalesAnalytics([], payments, [], [], [], 'day', now))
}, 60_000)
