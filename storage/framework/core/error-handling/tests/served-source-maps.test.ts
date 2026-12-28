import type { MonitoringConfig } from '@stacksjs/types'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { gunzipSync } from 'node:zlib'
import { processDirectives, servedBundleFiles } from '@stacksjs/stx'
import { SourceMapConsumer } from '@stacksjs/stx/source-maps'
import { isBlockedSourceMapPath } from '../src/browser-bughq'
import { pendingServedScripts, startServedSourceMapUploads, uploadServedSourceMaps } from '../src/served-source-maps'

const KEYS = ['STX_DIR', 'STX_SOURCE_MAPS', 'BUGHQ_UPLOAD_TOKEN', 'BUGHQ_RELEASE', 'APP_RELEASE', 'APP_ENV', 'NODE_ENV'] as const
const config = { enabled: true, browser: { bughq: { key: 'public-key', host: 'https://bughq.example', environments: ['production'] } } } as unknown as MonitoringConfig

describe('source maps of served scripts', () => {
  let root: string
  let before: Record<string, string | undefined>
  /** The scripts on disk, and the map each has: null for one that holds nothing of the project. */
  let served: Record<string, object | null>
  let made: string[]
  let sent: Array<{ url: URL, auth: string | null, map: unknown }>
  let answer: (file: string) => Response

  const maker = {
    servedBundleFiles: () => Object.keys(served).sort(),
    servedBundleSourceMap: async (file: string) => {
      made.push(file)
      return served[file]
    },
    projectTemplates: () => [],
    readMinifiedScripts: () => [],
  }
  const send = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    sent.push({ url, auth: new Headers(init?.headers).get('authorization'), map: JSON.parse(gunzipSync(init?.body as Uint8Array).toString('utf8')) })
    return answer(url.searchParams.get('file')!)
  }) as typeof fetch
  const target = (release = 'rel-1') => ({ root, host: 'https://bughq.example', release })
  const round = (release?: string) => uploadServedSourceMaps(target(release), 'upload-token', maker, send)

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'stacks-served-maps-'))
    before = Object.fromEntries(KEYS.map(key => [key, process.env[key]]))
    for (const key of KEYS) delete process.env[key]
    process.env.APP_ENV = 'production'
    process.env.STX_DIR = join(root, 'state')
    served = { 'modules.aaaaaaaaaaaaaaaa.js': { version: 3, sources: ['resources/views/index.stx'] }, 'modules.bbbbbbbbbbbbbbbb.js': null }
    made = []
    sent = []
    answer = () => new Response(null, { status: 200 })
  })
  afterEach(() => {
    for (const key of KEYS) {
      if (before[key] === undefined) delete process.env[key]
      else process.env[key] = before[key]
    }
    rmSync(root, { recursive: true, force: true })
  })

  it('uploads each script once, under the name and release an error carries', async () => {
    const first = await round()
    expect(first).toMatchObject({ uploaded: 1, failed: 0 })
    expect(first.message).toContain('rel-1')
    expect(sent).toHaveLength(1)
    expect(sent[0]!.url.origin + sent[0]!.url.pathname).toBe('https://bughq.example/api/debug-files')
    expect(Object.fromEntries(sent[0]!.url.searchParams)).toEqual({ kind: 'sourcemap', release: 'rel-1', file: 'modules.aaaaaaaaaaaaaaaa.js' })
    expect(sent[0]!.auth).toBe('Bearer upload-token')
    expect(sent[0]!.map).toEqual({ version: 3, sources: ['resources/views/index.stx'] })

    // Neither the uploaded one nor the one without a map is made again.
    expect(await round()).toEqual({ uploaded: 0, failed: 0, message: '' })
    expect(made).toHaveLength(2)
    served['modules.cccccccccccccccc.js'] = { version: 3, sources: ['a.ts'] }
    expect(pendingServedScripts(target(), maker)).toEqual(['modules.cccccccccccccccc.js'])
    expect((await round()).uploaded).toBe(1)
    // Another release's errors look for their own maps.
    expect((await round('rel-2')).uploaded).toBe(2)
  })

  it('tries a refused script again next round, and does not hold up the others', async () => {
    served['modules.cccccccccccccccc.js'] = { version: 3, sources: ['c.ts'] }
    answer = file => new Response(null, { status: file.includes('aaaa') ? 503 : 200 })
    const first = await round()
    expect(first).toMatchObject({ uploaded: 1, failed: 1 })
    expect(first.message).toContain('modules.aaaaaaaaaaaaaaaa.js: HTTP 503')
    expect(first.message).not.toContain('upload-token')
    answer = () => new Response(null, { status: 200 })
    expect(await round()).toMatchObject({ uploaded: 1, failed: 0 })
  })

  it('stops asking a BugHQ that does not answer', async () => {
    served = Object.fromEntries(['1', '2', '3', '4', '5'].map(n => [`modules.${n.repeat(16)}.js`, { version: 3, sources: ['x.ts'] }]))
    answer = () => { throw new Error('connection refused') }
    expect(await round()).toMatchObject({ uploaded: 0, failed: 3 })
    expect(sent).toHaveLength(3)
    expect(existsSync(join(root, 'state/uploaded-source-maps.json.lock'))).toBe(false)
  })

  it('leaves a round to the process already at it, unless that one died', async () => {
    const lock = join(root, 'state/uploaded-source-maps.json.lock')
    mkdirSync(join(root, 'state'), { recursive: true })
    writeFileSync(lock, '1')
    expect(await round()).toEqual({ uploaded: 0, failed: 0, message: '' })
    expect(sent).toHaveLength(0)
    const old = new Date(Date.now() - 60 * 60 * 1000)
    utimesSync(lock, old, old)
    expect((await round()).uploaded).toBe(1)
  })

  it('resolves a relative STX_DIR against target.root rather than process.cwd()', async () => {
    process.env.STX_DIR = 'custom-stx-state'
    const first = await round()
    expect(first).toMatchObject({ uploaded: 1, failed: 0 })
    expect(existsSync(join(root, 'custom-stx-state/uploaded-source-maps.json'))).toBe(true)
    expect(existsSync(join(process.cwd(), 'custom-stx-state'))).toBe(false)
    expect(pendingServedScripts(target(), maker)).toEqual([])
  })

  it('continues uploading remaining scripts when one source map build throws', async () => {
    served['modules.cccccccccccccccc.js'] = { version: 3, sources: ['c.ts'] }
    const flakyMaker = {
      ...maker,
      servedBundleSourceMap: async (file: string) => {
        if (file.includes('aaaa'))
          throw new Error('corrupt bundle origin')
        return served[file]
      },
    }
    const result = await uploadServedSourceMaps(target(), 'upload-token', flakyMaker, send)
    expect(result).toMatchObject({ uploaded: 1, failed: 1 })
    expect(result.message).toContain('modules.aaaaaaaaaaaaaaaa.js: corrupt bundle origin')
    expect(sent.map(item => item.url.searchParams.get('file'))).toEqual(['modules.cccccccccccccccc.js'])
  })

  describe('on the page server', () => {
    const start = (options: { loadMaker?: () => Promise<object>, results?: Array<{ ok: boolean, output: string }> } = {}, monitoring = config) => {
      const lines: string[] = []
      const rounds: unknown[] = []
      const uploads = startServedSourceMapUploads(monitoring, {
        root,
        log: { info: line => lines.push(`info ${line}`), warn: line => lines.push(`warn ${line}`) },
        loadMaker: options.loadMaker ?? (async () => maker),
        runRound: async (to) => {
          rounds.push(to)
          return options.results?.shift() ?? { ok: true, output: '' }
        },
        firstRoundMs: 1,
        intervalMs: 5,
      })
      return { uploads, lines, rounds }
    }

    it('has stx keep what maps are made from, and starts a round only when a script is new', async () => {
      process.env.BUGHQ_UPLOAD_TOKEN = 'upload-token'
      process.env.BUGHQ_RELEASE = 'rel-1'
      const { uploads, rounds } = start()
      expect(process.env.STX_SOURCE_MAPS).toBe('1')
      await Bun.sleep(40)
      expect(rounds[0]).toEqual(target())
      await round()
      const before = rounds.length
      await Bun.sleep(40)
      uploads!.stop()
      expect(rounds.length - before).toBeLessThanOrEqual(1)
    })

    it('reports a failure once, not every round', async () => {
      process.env.BUGHQ_UPLOAD_TOKEN = 'upload-token'
      process.env.BUGHQ_RELEASE = 'rel-1'
      const failure = { ok: false, output: 'Uploaded 0 source map(s), 1 failed (HTTP 503).' }
      const { uploads, lines } = start({ results: [failure, { ...failure }, { ...failure }] })
      await Bun.sleep(60)
      uploads!.stop()
      expect(lines.filter(line => line.includes('HTTP 503'))).toHaveLength(1)
    })

    it('does nothing without a token, a release or browser reporting, and respects being turned off', () => {
      const noToken = start()
      expect(noToken.uploads).toBeNull()
      expect(noToken.lines.join()).toContain('BUGHQ_UPLOAD_TOKEN is not set')
      process.env.BUGHQ_UPLOAD_TOKEN = 'upload-token'
      expect(start().lines.join()).toContain('no release name')
      process.env.BUGHQ_RELEASE = 'rel-1'
      expect(start({}, { enabled: true } as MonitoringConfig).uploads).toBeNull()
      expect(process.env.STX_SOURCE_MAPS).toBeUndefined()
      process.env.STX_SOURCE_MAPS = '0'
      expect(start().uploads).toBeNull()
      expect(process.env.STX_SOURCE_MAPS).toBe('0')
    })

    it('says so once when stx is too old to make maps', async () => {
      process.env.BUGHQ_UPLOAD_TOKEN = 'upload-token'
      process.env.BUGHQ_RELEASE = 'rel-1'
      const { uploads, lines, rounds } = start({ loadMaker: async () => ({}) })
      await Bun.sleep(40)
      uploads!.stop()
      expect(rounds).toHaveLength(0)
      expect(lines.filter(line => line.includes('makes no source maps'))).toHaveLength(1)
    })
  })

  it('is started by the page server before stx renders, and stopped on shutdown', () => {
    const server = readFileSync(join(import.meta.dir, '../../buddy/src/production-server.ts'), 'utf8')
    const at = server.indexOf('startServedSourceMapUploads(monitoringConfig')
    expect(at).toBeGreaterThan(-1)
    expect(at).toBeLessThan(server.indexOf('await stxServe('))
    expect(server).toContain('onShutdown: () => sourceMapUploads?.stop()')
  })

  it('maps real served stx component and module bundles via the upload subprocess', async () => {
    const prevCwd = process.cwd()
    const projectRoot = realpathSync(root)
    const uploadedMaps = new Map<string, { release: string, raw: string }>()
    const receiver = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (req.method !== 'POST' || url.pathname !== '/api/debug-files')
          return new Response('Not Found', { status: 404 })
        if (req.headers.get('authorization') !== 'Bearer e2e-upload-token')
          return new Response('Unauthorized', { status: 401 })
        const file = url.searchParams.get('file') ?? ''
        const release = url.searchParams.get('release') ?? ''
        const raw = gunzipSync(new Uint8Array(await req.arrayBuffer())).toString('utf8')
        uploadedMaps.set(file, { release, raw })
        return Response.json({ ok: true }, { status: 201 })
      },
    })

    let uploads: ReturnType<typeof startServedSourceMapUploads> = null
    try {
      mkdirSync(join(projectRoot, 'resources/views'), { recursive: true })
      mkdirSync(join(projectRoot, 'resources/components'), { recursive: true })
      mkdirSync(join(projectRoot, 'resources/lib'), { recursive: true })

      const helperSource = [
        'export function computeOrderTotal(items: number[]): number {',
        '  if (items.length === 0) {',
        '    throw new Error("ORDER_HELPER_BOOM")',
        '  }',
        '  return items.reduce((sum, n) => sum + n, 0)',
        '}',
        '',
      ].join('\n')
      writeFileSync(join(projectRoot, 'resources/lib/order-helper.ts'), helperSource)

      const componentSource = [
        '<div class="checkout-widget">',
        '  <button @click="submitCheckoutOrder()">Checkout</button>',
        '</div>',
        '<script client>',
        '  const cartStatus = state("idle")',
        '  const cartDiscount = state(0)',
        '',
        '  function validateCheckoutCart(status, discount) {',
        '    const normalizedStatus = status.trim().toLowerCase()',
        '    if (normalizedStatus === "idle" && discount === 0) {',
        '      throw new Error("COMPONENT_STX_CLICK_BOOM:" + normalizedStatus)',
        '    }',
        '    return normalizedStatus',
        '  }',
        '',
        '  function submitCheckoutOrder() {',
        '    const validated = validateCheckoutCart(cartStatus(), cartDiscount())',
        '    cartStatus.set("done:" + validated)',
        '  }',
        '</script>',
        '',
      ].join('\n')
      writeFileSync(join(projectRoot, 'resources/components/CheckoutWidget.stx'), componentSource)

      const pageSource = [
        '<main>',
        '  <CheckoutWidget />',
        '  <CheckoutWidget />',
        '  <button @click="triggerHelperBoom()">Total</button>',
        '</main>',
        '<script client>',
        '  import { computeOrderTotal } from "../lib/order-helper.ts"',
        '  const items = state([])',
        '  function triggerHelperBoom() {',
        '    computeOrderTotal(items())',
        '  }',
        '</script>',
        '',
      ].join('\n')
      const pagePath = join(projectRoot, 'resources/views/index.stx')
      writeFileSync(pagePath, pageSource)

      process.env.STX_DIR = 'storage/framework/stx'
      process.env.BUGHQ_UPLOAD_TOKEN = 'e2e-upload-token'
      process.env.BUGHQ_RELEASE = 'rel-e2e-2361'

      const logs: string[] = []
      const liveConfig = {
        enabled: true,
        browser: {
          bughq: {
            key: 'public-key',
            host: `http://127.0.0.1:${receiver.port}`,
            environments: ['production'],
          },
        },
      } as unknown as MonitoringConfig

      // Mirrors production-server.ts: start uploads before rendering so STX_SOURCE_MAPS=1 is active.
      uploads = startServedSourceMapUploads(liveConfig, {
        root: projectRoot,
        log: { info: line => logs.push(`info ${line}`), warn: line => logs.push(`warn ${line}`) },
        firstRoundMs: 60_000,
      })
      expect(uploads).not.toBeNull()
      expect(process.env.STX_SOURCE_MAPS).toBe('1')
      uploads!.stop()

      process.chdir(projectRoot)
      const rendered = await processDirectives(
        pageSource,
        {},
        pagePath,
        {
          buildMode: 'serve',
          autoShell: true,
          externalizePageSetup: true,
          minifyClient: true,
          componentsDir: join(projectRoot, 'resources/components'),
        } as Parameters<typeof processDirectives>[3],
        new Set<string>(),
      )
      process.chdir(prevCwd)

      const linkedBundles = [...rendered.matchAll(/src="(\/_stx\/modules\.[0-9a-f]{16}\.js)"/g)].map(m => m[1]!)
      expect(linkedBundles.length).toBeGreaterThanOrEqual(2)
      for (const urlPath of linkedBundles)
        expect(isBlockedSourceMapPath(`${urlPath}.map`)).toBe(true)

      const onDisk = servedBundleFiles(projectRoot)
      expect(onDisk.length).toBeGreaterThanOrEqual(2)
      for (const file of onDisk) {
        const diskPath = join(projectRoot, 'storage/framework/stx/module-bundles', file.replace(/^modules\./, ''))
        expect(readFileSync(diskPath, 'utf8')).not.toMatch(/sourceMappingURL/i)
      }

      // Exercise the real short-lived upload subprocess (runRoundInProcess + import.meta.main).
      uploads = startServedSourceMapUploads(liveConfig, {
        root: projectRoot,
        log: { info: line => logs.push(`info ${line}`), warn: line => logs.push(`warn ${line}`) },
        firstRoundMs: 10,
        intervalMs: 60_000,
      })

      const deadline = Date.now() + 15_000
      while (Date.now() < deadline && logs.length === 0)
        await Bun.sleep(50)
      uploads!.stop()

      expect(logs.some(line => line.includes('Uploaded ') && line.includes('rel-e2e-2361'))).toBe(true)
      expect(uploadedMaps.size).toBe(onDisk.length)

      const locateNeedle = (code: string, needle: string): { line: number, column: number } | null => {
        const idx = code.indexOf(needle)
        if (idx === -1)
          return null
        const lines = code.slice(0, idx).split('\n')
        return { line: lines.length, column: lines[lines.length - 1]!.length }
      }

      let mappedComponentLine: { source: string | null, line: number | null } | null = null
      let mappedHelperLine: { source: string | null, line: number | null } | null = null
      for (const [file, uploaded] of uploadedMaps) {
        expect(uploaded.release).toBe('rel-e2e-2361')
        const bundleCode = readFileSync(join(projectRoot, 'storage/framework/stx/module-bundles', file.replace(/^modules\./, '')), 'utf8')
        const consumer = new SourceMapConsumer(uploaded.raw)

        const compPos = locateNeedle(bundleCode, 'COMPONENT_STX_CLICK_BOOM')
        if (compPos) {
          const orig = consumer.originalPositionFor(compPos)
          mappedComponentLine = { source: orig.source, line: orig.line }
        }
        const helperPos = locateNeedle(bundleCode, 'ORDER_HELPER_BOOM')
        if (helperPos) {
          const orig = consumer.originalPositionFor(helperPos)
          mappedHelperLine = { source: orig.source, line: orig.line }
        }
      }

      expect(mappedComponentLine).toEqual({ source: 'resources/components/CheckoutWidget.stx', line: 11 })
      expect(mappedHelperLine).toEqual({ source: 'resources/lib/order-helper.ts', line: 3 })
    }
    finally {
      uploads?.stop()
      process.chdir(prevCwd)
      receiver.stop(true)
    }
  })
})
