import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { captureScreenshots, publishScreenshots, type ScreenshotConfig, validateScreenshotConfig } from '../src/screenshots'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const page = { id: 'home', title: 'Home', description: 'Home screen', path: '/', waitFor: 'main' }
const config = { baseUrl: 'https://example.test', outDir: 'screens', pages: [page], models: false } satisfies ScreenshotConfig
const viewports = [{ name: 'phone', width: 320, height: 640 }, { name: 'wide', width: 1200, height: 800 }]
const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex')

async function saved(settings: Partial<ScreenshotConfig> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'saved-screens-'))
  roots.push(root)
  await Bun.write(join(root, 'config/screenshots.ts'), `export default ${JSON.stringify({ ...config, viewports, ...settings })}`)
  const report = await captureScreenshots({ root, list: true })
  const manifest = join(root, 'screens/manifest.json')
  for (const viewport of viewports) {
    const file = `home/default-${viewport.name}.png`
    await Bun.write(join(root, 'screens', file), viewport.name)
    report.results.push({ ...page, profile: 'default', viewport, status: 'captured', file, sha256: digest(viewport.name) })
  }
  const save = () => Bun.write(manifest, JSON.stringify(report))
  await save()
  return { root, report, save, manifest }
}

test('partial capture preserves the original manifest when model sources changed', async () => {
  const { root, report, save, manifest } = await saved({ pages: [{ ...page, viewports: ['wide'] }] })
  report.models.sourceHash = 'older'
  await save()
  await expect(captureScreenshots({ root, viewports: ['phone'] })).rejects.toThrow('complete capture')
  expect(await Bun.file(manifest).json()).toEqual(report)
})

test('different profile and viewport pairs cannot share a PNG', async () => {
  const profiles = { staff: {}, 'staff-dark': {} }
  const devices = [...viewports, { ...viewports[0]!, name: 'dark-phone' }]
  await expect(validateScreenshotConfig({ ...config, profiles, viewports: devices })).rejects.toThrow('staff-dark-phone.png')
})

test('publishing a single viewport cannot replace the full gallery', async () => {
  const { root, report, save } = await saved({ docs: { base: '/screens', page: 'screens.md' } })
  await publishScreenshots({ root })
  const pageFile = Bun.file(join(root, 'screens.md'))
  const original = await pageFile.text()
  report.results.pop()
  await save()
  await expect(publishScreenshots({ root })).rejects.toThrow('only part')
  expect(await pageFile.text()).toBe(original)
})

test('publishing verifies image bytes before overwriting the generated page', async () => {
  const { root, manifest } = await saved({ docs: { base: '/screens', page: 'screens.md' } })
  const original = await Bun.file(manifest).text()
  await Bun.write(join(root, 'screens/home/default-wide.png'), 'changed')
  await expect(publishScreenshots({ root })).rejects.toThrow('Screenshot bytes changed')
  expect(await Bun.file(manifest).text()).toBe(original)
  expect(await Bun.file(join(root, 'screens.md')).exists()).toBe(false)
})

test('check rejects a captured row with no file', async () => {
  const { root, report, save } = await saved()
  delete report.results[0]!.file
  await save()
  await expect(captureScreenshots({ root, check: true })).rejects.toThrow('Screenshot bytes changed')
})

test('check requires a film for each configured viewport with captures', async () => {
  const { root, report, save } = await saved({ film: true })
  const file = 'film-phone.mp4'
  await Bun.write(join(root, 'screens', file), 'video')
  report.films = [{ viewport: 'phone', file, sha256: digest('video'), screens: 1, seconds: 2 }]
  await save()
  await expect(captureScreenshots({ root, check: true })).rejects.toThrow('film is missing')
})

test('list reflects edits to the same config file in a long-lived process', async () => {
  const { root } = await saved()
  await Bun.write(join(root, 'config/screenshots.ts'), `export default ${JSON.stringify({ ...config, pages: [{ ...page, title: 'Dashboard' }] })}`)
  expect((await captureScreenshots({ root, list: true })).inventory[0]!.title).toBe('Dashboard')
})

test('publishing cannot reuse an old route after changing the inventory', async () => {
  const { root } = await saved()
  const changed = { ...config, viewports, pages: [{ ...page, path: '/new' }] }
  await Bun.write(join(root, 'config/screenshots.ts'), `export default ${JSON.stringify(changed)}`)
  await expect(publishScreenshots({ root })).rejects.toThrow('inventory')
})

test.each(['query', 'width', 'height'])('publishing rejects a new %s under the same route and viewport names', async (change) => {
  const path = '/?view=private-fixture'
  const { root, manifest } = await saved({ pages: [{ ...page, path }] })
  const original = await Bun.file(manifest).text()
  expect(original).not.toContain('private-fixture')
  const changed = {
    ...config,
    pages: [{ ...page, path: change === 'query' ? '/?view=public' : path }],
    viewports: viewports.map(viewport => change === 'query' ? viewport : { ...viewport, [change]: 700 }),
  }
  await Bun.write(join(root, 'config/screenshots.ts'), `export default ${JSON.stringify(changed)}`)
  await expect(publishScreenshots({ root })).rejects.toThrow('inventory')
  expect(await Bun.file(manifest).text()).toBe(original)
})
