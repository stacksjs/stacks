import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomNonSecure } from '@stacksjs/browser'
import { template } from '@stacksjs/email'
import { uploadDashboardFiles } from '../../storage/framework/defaults/app/Actions/Dashboard/Content/file-manager'
import { workspacePackageRowsAsync } from '../../storage/framework/defaults/app/Actions/Dashboard/Library/library-source'
import { discoverActionSources } from '../../storage/framework/defaults/app/Actions/Dashboard/Source/source-inventory'

const ROOT = resolve(import.meta.dir, '../..')
const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

describe('Wave 3 dashboard & repo-wide hygiene (W3-17)', () => {
  test('uploadDashboardFiles rejects disguised active web content and oversized buffers before calling put (#212)', async () => {
    let putCalls = 0
    const fakeManager: any = {
      getConfiguredDisks: () => ['public'],
      getDiskConfig: () => ({ visibility: 'public' }),
      disk: () => ({
        deleteFile: async () => {},
      }),
      put: async () => {
        putCalls++
        return { path: 'x.txt', url: '/x.txt', size: 10 }
      },
    }

    // Disguised HTML uploaded as .txt on a public disk
    await expect(
      uploadDashboardFiles({
        disk: 'public',
        files: [{
          name: 'notes.txt',
          mimeType: 'text/plain',
          buffer: new TextEncoder().encode('<!DOCTYPE html><script>alert(1)</script>'),
        } as any],
      }, fakeManager),
    ).rejects.toThrow(/Active web content/i)

    // Oversized buffer without declared .size property
    await expect(
      uploadDashboardFiles({
        disk: 'public',
        files: [{
          name: 'huge.bin',
          mimeType: 'application/octet-stream',
          buffer: new Uint8Array(10 * 1024 * 1024 + 1),
        } as any],
      }, fakeManager),
    ).rejects.toThrow(/10 MB or smaller/i)

    expect(putCalls).toBe(0)
  })

  test('workspacePackageRowsAsync and discoverActionSources work asynchronously with caching (#230)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'w3-lib-src-'))
    tempDirs.push(dir)

    await mkdir(join(dir, 'packages/alpha'), { recursive: true })
    await writeFile(join(dir, 'bun.lock'), JSON.stringify({
      workspaces: { 'packages/alpha': {} },
    }))
    await writeFile(join(dir, 'packages/alpha/package.json'), JSON.stringify({
      name: '@example/alpha',
      version: '1.2.3',
      description: 'Alpha pkg',
      license: 'MIT',
    }))

    const rows = await workspacePackageRowsAsync(dir)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.name).toBe('@example/alpha')

    await mkdir(join(dir, 'app/Actions'), { recursive: true })
    await writeFile(join(dir, 'app/Actions/HelloAction.ts'), `
      export default new Action({
        name: 'HelloAction',
        description: 'Says hello',
        method: 'GET',
      })
    `)
    const actions = await discoverActionSources(dir)
    expect(actions.some(a => a.name === 'HelloAction')).toBe(true)
  })

  test('randomNonSecure generates valid URL-safe CSPRNG strings (#231)', () => {
    const ids = new Set<string>()
    for (let i = 0; i < 100; i++) {
      const id = randomNonSecure(24)
      expect(id).toHaveLength(24)
      expect(/^[A-Za-z0-9_-]{24}$/.test(id)).toBe(true)
      ids.add(id)
    }
    expect(ids.size).toBe(100)
  })

  test('order-confirmation.stx renders structured items with HTML escaping (#232)', async () => {
    const { html } = await template('order-confirmation', {
      variables: {
        orderId: 42,
        customerName: 'Ada',
        items: [
          { name: '<script>alert(1)</script> Mug', qty: 2, lineTotalLabel: '$20.00' },
        ],
        subtotalLabel: '$20.00',
        shippingLabel: '$5.00',
        totalLabel: '$25.00',
      },
      inline: false,
    })

    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; Mug')
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('$20.00')
  }, 60_000)

  test('static contracts: Kanban batched updates, SSH 0o600 atomic write, Windows taskkill, async sitemap walk, migrate UUID (#215, #229, #231, #233, #234)', async () => {
    const [boards, cols, cards, ssh, cmdRun, sitemap, migrate] = await Promise.all([
      readFile(resolve(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Kanban/BoardsReorderAction.ts'), 'utf8'),
      readFile(resolve(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Kanban/ColumnsReorderAction.ts'), 'utf8'),
      readFile(resolve(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Kanban/CardsReorderAction.ts'), 'utf8'),
      readFile(resolve(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Remote/ssh-runner.ts'), 'utf8'),
      readFile(resolve(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Infrastructure/command-run.ts'), 'utf8'),
      readFile(resolve(ROOT, 'storage/framework/defaults/app/Actions/SitemapAction.ts'), 'utf8'),
      readFile(resolve(ROOT, 'storage/framework/core/buddy/src/commands/migrate.ts'), 'utf8'),
    ])

    expect(boards).toContain('CASE id')
    expect(cols).toContain('CASE id')
    expect(cards).toContain('CASE id')
    expect(ssh).toContain('{ mode: 0o600 }')
    expect(ssh).toContain('await writeFile(')
    expect(cmdRun).toContain('taskkill')
    expect(sitemap).toContain('isSymbolicLink()')
    expect(sitemap).toContain('await readdir(')
    expect(migrate).toContain('randomUUID()')
  })
})
