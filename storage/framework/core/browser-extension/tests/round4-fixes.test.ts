import type { ChromeWebStoreConfig, ExtensionConfig } from '../src/types'
import { afterEach, describe, expect, it } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdtempSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildExtension } from '../src/build'
import { ChromeWebStoreClient } from '../src/chrome-web-store'
import { generateManifest } from '../src/manifest'
import { packageExtension } from '../src/package'
import { sanitizeExtensionHtml } from '../src/sanitize'

describe('@stacksjs/browser-extension round 4 fixes', () => {
  const dirs: string[] = []

  function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    dirs.push(dir)
    return dir
  }

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  })

  it('rewrites chrome.* to browser.* in nested Safari scripts (**/*.js)', async () => {
    const cwd = tempDir('ext-safari-nested-')
    await mkdir(join(cwd, 'src/content/nested'), { recursive: true })
    await Bun.write(join(cwd, 'src/content/nested/inject.ts'), 'export async function run() { return await chrome.storage.local.get("k") }\nrun()\n')

    const config: ExtensionConfig = {
      name: 'Nested Safari',
      description: 'Tests nested safari script rewriting.',
      content: [{ entry: 'src/content/nested/inject.ts', out: 'scripts/nested/inject.js', matches: ['<all_urls>'] }],
    }

    const { outdir } = await buildExtension(config, { cwd, target: 'safari', version: '1.0.0', minify: false })
    const code = await Bun.file(join(outdir, 'scripts/nested/inject.js')).text()
    expect(code).toContain('browser.storage.local.get')
    expect(code).not.toContain('chrome.storage.local.get')
  })

  it('removes pre-existing zip before zipping so deleted files do not linger', async () => {
    const cwd = tempDir('ext-zip-stale-')
    const outdir = join(cwd, 'dist')
    await mkdir(outdir, { recursive: true })
    await Bun.write(join(outdir, 'manifest.json'), '{"manifest_version":3}')
    await Bun.write(join(outdir, 'obsolete.txt'), 'old-file')

    const config: ExtensionConfig = {
      name: 'Stale Zip Test',
      description: 'Ensures stale zip entries are removed.',
      outdir: 'dist',
    }
    const outfile = join(cwd, 'out.zip')
    await packageExtension(config, { cwd, target: 'chrome', version: '1.0.0', build: false, outfile })

    // Remove obsolete.txt and re-package into the same zip path
    await rm(join(outdir, 'obsolete.txt'))
    await Bun.write(join(outdir, 'fresh.txt'), 'new-file')
    await packageExtension(config, { cwd, target: 'chrome', version: '1.0.0', build: false, outfile })

    const listProc = Bun.spawn(['unzip', '-Z1', outfile], { stdout: 'pipe', stderr: 'pipe' })
    expect(await listProc.exited).toBe(0)
    const entries = (await new Response(listProc.stdout).text()).trim().split('\n')
    expect(entries).toContain('fresh.txt')
    expect(entries).not.toContain('obsolete.txt')
  })

  it('escapes regex metacharacters cleanly in sanitizeExtensionHtml', () => {
    const html = [
      '<html><head><style>.x{}</style></head><body>',
      '<script>inlineEvil()</script>',
      '<script src="/popup+v2[1].min.js"></script>',
      '<script src="/popupXv2XminXjs"></script>',
      '<script src=\'/helper(a).js\'></script>',
      '</body></html>',
    ].join('\n')

    const sanitized = sanitizeExtensionHtml(html, ['popup+v2[1].min.js', 'helper(a).js'])
    expect(sanitized).toContain('<script src="popup+v2[1].min.js"></script>')
    expect(sanitized).toContain('<script src=\'helper(a).js\'></script>')
    expect(sanitized).not.toContain('inlineEvil()')
    expect(sanitized).not.toContain('popupXv2XminXjs')
    expect(sanitized).not.toContain('<style>')
  })

  it('writes extension pages under their configured page name even when template basename differs', async () => {
    const cwd = tempDir('ext-page-naming-')
    await mkdir(join(cwd, 'resources/views'), { recursive: true })
    await Bun.write(join(cwd, 'resources/views/custom-popup.stx'), '<main>Custom Named Popup</main>')

    const config: ExtensionConfig = {
      name: 'Page Naming',
      description: 'Tests template basename mismatch.',
      pages: { popup: 'resources/views/custom-popup.stx' },
    }
    const { outdir } = await buildExtension(config, { cwd, target: 'chrome', version: '1.0.0', minify: false })

    expect(existsSync(join(outdir, 'popup.html'))).toBe(true)
    expect(existsSync(join(outdir, 'custom-popup.html'))).toBe(false)
    expect(await Bun.file(join(outdir, 'popup.html')).text()).toContain('Custom Named Popup')
  })

  it('retries after OAuth token failure and refreshes tokens according to expires_in', async () => {
    const cwd = tempDir('ext-cws-token-')
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const saPath = join(cwd, 'sa.json')
    await Bun.write(saPath, JSON.stringify({
      client_email: 'pub@example.iam.gserviceaccount.com',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      token_uri: 'https://oauth2.example.test/token',
    }))

    let currentTime = 10_000
    let tokenCalls = 0
    const seenAuth: string[] = []
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url === 'https://oauth2.example.test/token') {
        tokenCalls++
        if (tokenCalls === 1)
          return Response.json({ error: 'temporarily_unavailable', error_description: 'try again' }, { status: 503 })
        return Response.json({ access_token: `tok-${tokenCalls}`, expires_in: 120 })
      }
      seenAuth.push(new Headers(init?.headers).get('Authorization') ?? '')
      return Response.json({ name: 'item', itemId: 'ext-1' })
    }) as typeof fetch

    const cfg: ChromeWebStoreConfig = { publisherId: 'pub-1', itemId: 'ext-1' }
    const client = new ChromeWebStoreClient({
      serviceAccountPath: saPath,
      baseUrl: 'https://chrome.example.test',
      fetch: fetcher,
      now: () => currentTime,
    })

    // First call fails during OAuth exchange; rejected promise must NOT stay cached
    await expect(client.fetchStatus(cfg)).rejects.toThrow('try again')

    // Second call succeeds and caches tok-2 (expires_in=120, buffer=60 => valid until 10_060)
    await client.fetchStatus(cfg)
    currentTime = 10_050
    await client.fetchStatus(cfg)
    expect(tokenCalls).toBe(2)

    // Advance past expiry buffer (10_060): must fetch a fresh token
    currentTime = 10_061
    await client.fetchStatus(cfg)
    expect(tokenCalls).toBe(3)
    expect(seenAuth).toEqual(['Bearer tok-2', 'Bearer tok-2', 'Bearer tok-3'])
  })

  it('omits type: module in manifest background when bundle format is iife', () => {
    const config: ExtensionConfig = {
      name: 'IIFE Background',
      description: 'Tests background manifest format.',
      background: 'src/background.ts',
    }

    expect(generateManifest(config, { version: '1.0.0', target: 'chrome' }).background)
      .toEqual({ service_worker: 'background.js' })
    expect(generateManifest(config, { version: '1.0.0', target: 'firefox' }).background)
      .toEqual({ scripts: ['background.js'] })
    expect(generateManifest(config, { version: '1.0.0', target: 'safari' }).background)
      .toEqual({ service_worker: 'background.js' })

    // Explicit esm opt-in still emits type: module for Chrome and Firefox
    expect(generateManifest(config, { version: '1.0.0', target: 'chrome', format: 'esm' }).background)
      .toEqual({ service_worker: 'background.js', type: 'module' })
    expect(generateManifest(config, { version: '1.0.0', target: 'firefox', format: 'esm' }).background)
      .toEqual({ scripts: ['background.js'], type: 'module' })
  })
})
