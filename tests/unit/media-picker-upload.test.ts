import { resolve } from 'node:path'
import { expect, test } from 'bun:test'
import { click, findChrome, waitFor } from '@stacksjs/testing/browser'
import { withStxPage } from './fixtures/stx-page'

const file = resolve(import.meta.dir, '../../storage/framework/defaults/resources/components/Dashboard/Content/Page.stx')
const page = `@import('./MediaPickerModal')
<script client>const chosen = state('')</script>
<MediaPickerModal :open="true" @select="chosen.set($event.url)" />
<output>{{ chosen() }}</output>`

const image = (name: string) => ({ id: `file:${name}`, name, type: 'png', size: 10, path: name, lastModified: null, mime_type: 'image/png', url: `/files/${name}`, starred: false, shared: true })

test.skipIf(!findChrome())('an upload can be inserted from a disk too large to list it, and the rest can be loaded', async () => {
  const limits: string[] = []
  await withStxPage(page, async (cdp) => {
    const cards = () => cdp.evaluate<string>("[...document.querySelectorAll('[role=button][aria-pressed]')].map(card => card.getAttribute('aria-label') + ':' + card.getAttribute('aria-pressed')).join()")
    await waitFor(async () => (await cards()) === 'Select first.png:false', 5000)
    expect(await cdp.evaluate("document.body.innerText.includes('more than 500 files and folders')")).toBe(true)

    await cdp.evaluate(`(() => {
      const input = document.querySelector('input[type=file]')
      const data = new DataTransfer()
      data.items.add(new File(['x'], 'new.png', { type: 'image/png' }))
      input.files = data.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    await waitFor(async () => (await cards()) === 'Select new.png:true,Select first.png:false', 5000)
    await click(cdp, { selector: 'button', text: 'Load 500 more' })
    await waitFor(() => limits.at(-1) === '1000', 5000)
    await click(cdp, { selector: 'button', text: 'Insert asset' })
    await waitFor(() => cdp.evaluate<boolean>("document.querySelector('output').textContent.trim() === '/files/new.png'"), 5000)
  }, { file, fetch: (request) => {
    const url = new URL(request.url)
    if (url.pathname.endsWith('/uploads'))
      return Response.json({ uploaded: [{ path: 'new.png', url: '/files/new.png', size: 1, tasks: [] }] }, { status: 201 })
    if (url.pathname === '/api/dashboard/files') {
      limits.push(url.searchParams.get('limit')!)
      return Response.json({ disk: 'public', disks: [], root: { ...image(''), type: 'folder', items: [image('first.png')] }, truncated: true })
    }
    return new Response(null, { status: 204 })
  } })
}, 60_000)
