import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { defaultConfig } from '@stacksjs/stx/config'
import { processDirectives } from '@stacksjs/stx/process'
import { click, findChrome, launch, navigate, settle } from '@stacksjs/testing/browser'

const components = resolve(import.meta.dir, '../../storage/framework/defaults/resources/components')

async function inBrowser(body: string, run: (cdp: any) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'stacks-interactive-'))
  let server: ReturnType<typeof Bun.serve> | undefined
  let browser: Awaited<ReturnType<typeof launch>> | undefined

  try {
    const html = await processDirectives(`<!doctype html><html><body>${body}</body></html>`, {}, join(root, 'Page.stx'), { ...defaultConfig, root, componentsDir: components, cache: false }, new Set())
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(html, { headers: { 'Content-Type': 'text/html' } }) })
    browser = await launch()
    await navigate(browser.cdp, `http://127.0.0.1:${server.port}/`)
    await settle(browser.cdp)
    await run(browser.cdp)
    expect(browser.cdp.errors).toEqual([])
  }
  finally {
    await browser?.close()
    server?.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}

test('the features sections render their own examples, and only pictures that ship', async () => {
  for (const name of ['PrimaryFeatures', 'PrimaryFeatures2', 'SecondaryFeatures']) {
    const root = join(tmpdir(), 'stacks-features')
    const html = await processDirectives(`<${name} />`, {}, join(root, 'Page.stx'), { ...defaultConfig, root, componentsDir: components, cache: false }, new Set())
    expect(html.match(/<button[^>]*data-index/g)?.length ?? 0).toBeGreaterThan(2)
    const pictures = [...html.matchAll(/<img[^>]*\ssrc="([^"]+)"/g)].map(match => match[1]!)
    expect(pictures.length).toBeGreaterThan(0)
    for (const picture of pictures) expect(existsSync(join(import.meta.dir, '../../public', picture))).toBe(true)
  }
})

for (const name of ['PrimaryFeatures', 'PrimaryFeatures2', 'SecondaryFeatures']) {
  test.skipIf(!findChrome())(`${name}: choosing a feature shows it`, async () => {
    await inBrowser(`<${name} :features="[{ title: 'One', name: 'One', description: 'First', image: '/one.png' }, { title: 'Two', name: 'Two', description: 'Second', image: '/two.png' }]" />`, async (cdp) => {
      const pressed = () => cdp.evaluate("[...document.querySelectorAll('button[data-index]')].map(button => button.getAttribute('aria-pressed')).join()")
      const shown = () => cdp.evaluate("[...document.querySelectorAll('[data-feature-panel]')].filter(panel => !panel.hidden && !panel.className.includes('opacity-60')).map(panel => panel.dataset.featurePanel).join()")
      expect((await pressed()).startsWith('true,false')).toBe(true)
      expect(await shown()).toBe('0')
      await click(cdp, 'button[data-index="1"]')
      await settle(cdp)
      expect((await pressed()).startsWith('false,true')).toBe(true)
      expect(await shown()).toBe('1')
    })
  }, 30_000)
}

test.skipIf(!findChrome())('forum: post buttons tell the page which post, and sorting asks for the topics in that order', async () => {
  const listeners = ['bookmark', 'like', 'reply', 'mark-solution', 'report'].map(event => `@${event}="heard.update(list => [...list, '${event}:' + $event])"`).join(' ')
  await inBrowser(`<script client>const heard = state([])</script><ForumPost id="7" title="Hello" :isOriginalPost="true" ${listeners}>Body</ForumPost><output>{{ heard().join() }}</output><ForumTopicList title="Topics" sort="popular"></ForumTopicList>`, async (cdp) => {
    for (const action of ['bookmark', 'like', 'reply', 'mark-solution', 'report'])
      await click(cdp, `[data-action="${action}"]`)
    await settle(cdp)
    expect(await cdp.evaluate("document.querySelector('output').textContent.trim()")).toBe('bookmark:7,like:7,reply:7,mark-solution:7,report:7')
    expect(await cdp.evaluate("document.querySelector('select').value")).toBe('popular')
    await cdp.evaluate("(() => { const select = document.querySelector('select'); select.value = 'unanswered'; select.dispatchEvent(new Event('change', { bubbles: true })) })()")
    await settle(cdp)
    expect(await cdp.evaluate('location.search')).toBe('?sort=unanswered')
  })
}, 30_000)

test('page builder sections can be chosen from the keyboard', async () => {
  const source = await readFile(join(components, 'Dashboard/Library/PageBuilderDashboard.stx'), 'utf8')
  expect(source).toMatch(/<button\s+type="button"\s+data-outline-select/)
  expect(source).toMatch(/:data-canvas-block="block\.id"[\s\S]{0,300}tabindex="0"[\s\S]{0,300}@keydown="handleCanvasBlockKeydown\(block\.id, \$event\)"/)
})
