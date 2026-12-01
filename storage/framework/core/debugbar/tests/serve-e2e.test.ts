/**
 * End-to-end Debugbar wiring tests against real `bun-plugin-stx/serve` (with
 * i18n Request rewriting) and a real `buddy serve` process (stacksjs/stacks#3534).
 *
 * Also verifies that the `peer.ts` `Bun.serve` monkey-patch is retired:
 * `bun-plugin-stx@0.2.983+` preserves `server.requestIP(request)` natively
 * across i18n Request reconstruction.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DEBUGBAR_ID_HEADER } from '../src/inject'
import { shutdownDebugbar } from '../src/runtime'
import { createViewsDebugbar } from '../src/views'

const frameworkRoot = resolve(import.meta.dir, '../../../../..')
const buddyCli = join(frameworkRoot, 'storage/framework/core/buddy/src/cli.ts')
const debugbarSrc = join(frameworkRoot, 'storage/framework/core/debugbar/src/views.ts')
const serverSrc = join(frameworkRoot, 'storage/framework/core/server/src/index.ts')

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const port = probe.port!
  await probe.stop(true)
  return port
}

async function waitForHttp(url: string, timeoutMs = 30_000): Promise<Response> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await fetch(url, { signal: AbortSignal.timeout(1000) }).catch(() => null)
    if (res && res.status === 200)
      return res
    await Bun.sleep(100)
  }
  throw new Error(`Timed out waiting for 200 from ${url}`)
}

async function waitForRecord(base: string, id: string, timeoutMs = 5000): Promise<Response> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await fetch(`${base}/__debugbar/requests/${id}`)
    if (res.status === 200)
      return res
    await Bun.sleep(25)
  }
  return fetch(`${base}/__debugbar/requests/${id}`)
}

async function stopChild(child: ReturnType<typeof Bun.spawn> | undefined): Promise<void> {
  if (!child)
    return
  try {
    child.kill('SIGTERM')
    await Promise.race([child.exited, Bun.sleep(2000)])
    child.kill('SIGKILL')
  }
  catch {}
}

afterEach(() => {
  shutdownDebugbar()
})

describe('Debugbar views server e2e wiring (#3534)', () => {
  test('never monkey-patches Bun.serve and preserves loopback peer across STX i18n Request rewriting', async () => {
    const originalServe = Bun.serve
    const localStore = await mkdtemp(join(tmpdir(), 'stacks-debugbar-no-patch-'))
    try {
      const localBar = createViewsDebugbar({
        appEnv: 'local',
        env: { APP_ENV: 'local', NODE_ENV: 'development', APP_DEBUG: 'true' },
        config: { enabled: true, storage: { path: localStore } },
      })
      expect(localBar).toBeDefined()
      // peer.ts monkey-patch is retired: Bun.serve stays untouched.
      expect(Bun.serve).toBe(originalServe)
    }
    finally {
      shutdownDebugbar()
      await rm(localStore, { recursive: true, force: true })
    }

    const root = await mkdtemp(join(tmpdir(), 'stacks-debugbar-i18n-'))
    const viewsDir = join(root, 'views')
    const localesDir = join(root, 'locales')
    const storageDir = join(root, 'debugbar-store')
    let child: ReturnType<typeof Bun.spawn> | undefined

    try {
      await Promise.all([
        mkdir(viewsDir, { recursive: true }),
        mkdir(localesDir, { recursive: true }),
      ])
      const port = await freePort()
      await Promise.all([
        symlink(join(frameworkRoot, 'node_modules'), join(root, 'node_modules'), 'junction'),
        writeFile(join(root, 'bunfig.toml'), 'preload = []\n'),
        writeFile(join(viewsDir, 'index.stx'), '<!doctype html><html><head><title>Home</title></head><body><h1>Hello</h1></body></html>\n'),
        writeFile(join(localesDir, 'en.yml'), 'hello: Hello\n'),
        writeFile(join(localesDir, 'fr.yml'), 'hello: Bonjour\n'),
        writeFile(join(root, 'driver.ts'), `
import { serve } from 'bun-plugin-stx/serve'
import { createViewsDebugbar } from ${JSON.stringify(debugbarSrc)}
import { viewClientAddress } from ${JSON.stringify(serverSrc)}

const originalServe = Bun.serve
const debugbar = createViewsDebugbar({
  appEnv: 'local',
  env: { APP_ENV: 'local', NODE_ENV: 'development', APP_DEBUG: 'true' },
  config: { enabled: true, storage: { path: ${JSON.stringify(storageDir)} } },
  clientAddress: (req, srv) => srv ? viewClientAddress(req, srv as any) : null,
})!
if (Bun.serve !== originalServe)
  throw new Error('Bun.serve was monkey-patched')

serve({
  patterns: ['views'],
  port: ${port},
  hostname: '127.0.0.1',
  quiet: true,
  i18n: {
    defaultLocale: 'en',
    locales: ['en', 'fr'],
    translationsDir: 'locales',
  },
  onRequest: (req, srv) => debugbar.onRequest(req, srv),
  onResponse: (req, res) => debugbar.onResponse(req, res),
})
`),
      ])

      child = Bun.spawn([process.execPath, 'driver.ts'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
      })

      const base = `http://127.0.0.1:${port}`
      await waitForHttp(`${base}/`)

      // Default locale and prefixed locale (which triggers i18n Request reconstruction).
      for (const path of ['/', '/fr']) {
        const res = await fetch(`${base}${path}`)
        expect(res.status).toBe(200)
        const id = res.headers.get(DEBUGBAR_ID_HEADER)
        expect(id).toBeTruthy()
        expect(res.headers.get('server-timing')).toContain(`debugbar;desc="${id}"`)
        const html = await res.text()
        expect(html).toContain('/__debugbar/assets/debugbar.js?v=')
        expect(html).toContain(`data-stacks-debugbar data-id="${id}"`)

        // /__debugbar/requests/:id succeeds on loopback without peer.ts.
        const recordRes = await waitForRecord(base, id!)
        expect(recordRes.status).toBe(200)
        const record = await recordRes.json() as { id: string, summary: { status: number } }
        expect(record.id).toBe(id)
        expect(record.summary.status).toBe(200)
      }

      // Client bundle asset is served cleanly.
      const assetRes = await fetch(`${base}/__debugbar/assets/debugbar.js`)
      expect(assetRes.status).toBe(200)
      expect(assetRes.headers.get('content-type')).toContain('javascript')

      // Loopback guard rejects spoofed remote requests and foreign Host headers.
      const remoteApi = await fetch(`${base}/__debugbar/requests`, {
        headers: { 'x-forwarded-for': '203.0.113.9' },
      })
      expect(remoteApi.status).toBe(403)

      const remotePage = await fetch(`${base}/`, {
        headers: { 'x-forwarded-for': '203.0.113.9' },
      })
      expect(remotePage.status).toBe(200)
      expect(remotePage.headers.get(DEBUGBAR_ID_HEADER)).toBeNull()
      expect(await remotePage.text()).not.toContain('/__debugbar/assets/debugbar.js')
    }
    finally {
      await stopChild(child)
      await rm(root, { recursive: true, force: true })
    }
  }, 45_000)

  test('real buddy serve process injects debugbar on loopback and enforces remote guard', async () => {
    let child: ReturnType<typeof Bun.spawn> | undefined

    try {
      const port = await freePort()
      const apiPort = await freePort()
      const base = `http://127.0.0.1:${port}`

      child = Bun.spawn([process.execPath, buddyCli, 'serve', '--port', String(port)], {
        cwd: frameworkRoot,
        env: {
          ...process.env,
          APP_ENV: 'local',
          NODE_ENV: 'development',
          APP_DEBUG: 'true',
          PORT: String(port),
          PORT_API: String(apiPort),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })

      const pageRes = await waitForHttp(`${base}/`, 35_000)
      const id = pageRes.headers.get(DEBUGBAR_ID_HEADER)
      expect(id).toBeTruthy()
      expect(pageRes.headers.get('server-timing')).toContain(`debugbar;desc="${id}"`)
      const html = await pageRes.text()
      expect(html).toContain('/__debugbar/assets/debugbar.js?v=')
      expect(html).toContain(`data-stacks-debugbar data-id="${id}"`)

      const recordRes = await waitForRecord(base, id!)
      expect(recordRes.status).toBe(200)
      const record = await recordRes.json() as { id: string, summary: { path: string, status: number } }
      expect(record.id).toBe(id)
      expect(record.summary.path).toBe('/')
      expect(record.summary.status).toBe(200)

      const blocked = await fetch(`${base}/__debugbar/requests`, {
        headers: { 'x-forwarded-for': '203.0.113.42' },
      })
      expect(blocked.status).toBe(403)
    }
    finally {
      await stopChild(child)
    }
  }, 45_000)
})
