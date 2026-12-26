/**
 * The webhook and quarantine pages asked for one page and showed it as the
 * whole list, though the server said how many there were.
 */
import { resolve } from 'node:path'
import { expect, test } from 'bun:test'
import { click, findChrome, waitFor } from '@stacksjs/testing/browser'
import { withStxPage } from './fixtures/stx-page'

const components = resolve(import.meta.dir, '../../storage/framework/defaults/resources/components/Dashboard')
const remainder = `document.querySelector('[data-list-remainder]')?.innerText.split('\\n')[0].trim() ?? ''`

test.skipIf(!findChrome())('webhook endpoints: says how many there are and loads the rest', async () => {
  const total = 230
  const asked: string[] = []
  const endpoint = (index: number) => ({ id: `endpoint-${index}`, owner_type: 'app', owner_id: 'default', url: `https://example.com/${index}`, events: [], status: 'active', failure_count: 0, disabled_at: null, disabled_reason: null, previous_secret_expires_at: null, created_at: 1_700_000_000_000 })

  await withStxPage(`@import('./WebhooksDashboard')\n<WebhooksDashboard />`, async (cdp) => {
    const shows = (text: string) => waitFor(async () => (await cdp.evaluate<string>(remainder)).startsWith(text), 5000)

    await shows('Showing 100 of 230 endpoints.')
    expect(await cdp.evaluate(`document.body.innerText.includes('230 configured endpoints')`)).toBe(true)

    await click(cdp, { selector: 'button', text: 'Load more' })
    await shows('Showing 200 of 230 endpoints.')

    // Refreshing keeps what was loaded instead of falling back to the first page.
    asked.length = 0
    // By what it shows: its text also holds the label it wears while loading.
    await cdp.evaluate(`[...document.querySelectorAll('button')].find(button => button.innerText.trim() === 'Refresh').click()`)
    await waitFor(() => asked.length === 2, 5000)
    await shows('Showing 200 of 230 endpoints.')
    expect(asked).toEqual(['1', '2'])

    await click(cdp, { selector: 'button', text: 'Load more' })
    await waitFor(() => cdp.evaluate<boolean>(`!document.querySelector('[data-list-remainder]')`), 5000)
    expect(asked.at(-1)).toBe('3')
  }, { file: resolve(components, 'Webhooks/Page.stx'), fetch: (request) => {
    const { pathname, searchParams } = new URL(request.url)
    if (pathname === '/api/dashboard/webhooks/endpoints') {
      const [page, size] = [Number(searchParams.get('page')), Number(searchParams.get('per_page'))]
      asked.push(String(page))
      const rows = Array.from({ length: total }, (_, index) => endpoint(index)).slice((page - 1) * size, page * size)
      return Response.json({ endpoints: rows, pagination: { page, per_page: size, total, total_pages: 3 } })
    }
    return Response.json({ events: [] })
  } })
}, 60_000)

test.skipIf(!findChrome())('quarantine: says how many match and loads the rest', async () => {
  const total = 260
  const item = (index: number) => ({ id: `file-${index}`, originalDisk: 'local', originalPath: `uploads/${index}.exe`, originalName: `${index}.exe`, storageKey: null, size: 10, sha256: 'a'.repeat(64), signature: 'Test', verdict: 'infected', driver: 'test', surface: 'uploads', uploader: null, quarantinedAt: '2026-01-01T00:00:00.000Z' })

  await withStxPage(`@import('./QuarantineDashboard')\n<QuarantineDashboard />`, async (cdp) => {
    await waitFor(async () => (await cdp.evaluate<string>(remainder)).startsWith('Showing 200 of 260 files.'), 5000)
    await click(cdp, { selector: 'button', text: 'Load more' })
    await waitFor(() => cdp.evaluate<boolean>(`!document.querySelector('[data-list-remainder]')`), 5000)
    expect(await cdp.evaluate(`document.body.innerText.includes('260')`)).toBe(true)
  }, { file: resolve(components, 'Security/Page.stx'), fetch: (request) => {
    const { pathname, searchParams } = new URL(request.url)
    if (pathname !== '/api/dashboard/security/quarantine')
      return new Response(null, { status: 204 })
    const offset = Number(searchParams.get('offset'))
    const rows = Array.from({ length: total }, (_, index) => item(index)).slice(offset, offset + Number(searchParams.get('limit')))
    return Response.json({ items: rows, total, retentionDays: 30 })
  } })
}, 60_000)
