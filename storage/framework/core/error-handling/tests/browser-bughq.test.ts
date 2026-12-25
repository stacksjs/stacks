import type { MonitoringConfig } from '@stacksjs/types'
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  BROWSER_BUGHQ_SCRIPT_PATH,
  browserMonitoringCspSources,
  collectSourceMapFiles,
  handleBrowserBugHqScriptRequest,
  injectBrowserMonitoringHead,
  injectsBrowserMonitoringHead,
  isBlockedSourceMapPath,
  renderBrowserBugHqModule,
  resolveBrowserBugHqConfig,
  sourceMapScriptName,
  uploadBrowserSourceMaps,
} from '../src/browser-bughq'

const tempDirs: string[] = []

function makeTempDir(prefix = 'stacks-browser-bughq-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

const PAGE_HTML = '<!doctype html><html><head><title>MapsHQ</title></head><body><h1>Hello</h1></body></html>'

function htmlResponse(body = PAGE_HTML, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
  })
}

const prodConfig: MonitoringConfig = {
  enabled: true,
  bughq: {
    key: 'server-key-do-not-leak',
  },
  browser: {
    bughq: {
      key: 'pub_browser_key_123',
      host: 'https://bughq.example',
      project: 'mapshq-web',
      tags: { app: 'mapshq' },
    },
  },
}

describe('resolveBrowserBugHqConfig & key isolation (#3727)', () => {
  it('gates on APP_ENV using the remote telemetry allowlist by default', () => {
    expect(resolveBrowserBugHqConfig(prodConfig, { env: { APP_ENV: 'local' } })).toBeNull()
    expect(resolveBrowserBugHqConfig(prodConfig, { env: { APP_ENV: 'test' } })).toBeNull()
    expect(resolveBrowserBugHqConfig(prodConfig, { env: {} })).toBeNull()

    const prod = resolveBrowserBugHqConfig(prodConfig, { env: { APP_ENV: 'production' } })
    expect(prod).not.toBeNull()
    expect(prod?.key).toBe('pub_browser_key_123')
    expect(prod?.host).toBe('https://bughq.example')
    expect(prod?.project).toBe('mapshq-web')
    expect(prod?.environment).toBe('production')

    const staging = resolveBrowserBugHqConfig(prodConfig, { env: { APP_ENV: 'stage' } })
    expect(staging?.environment).toBe('staging')
  })

  it('never inherits the server BugHQ key or exposes private tokens', () => {
    const serverOnly: MonitoringConfig = {
      enabled: true,
      bughq: { key: 'server-only-key', dsn: 'https://server-dsn-key@bughq.org/proj' },
      browser: { bughq: {} },
    }
    expect(resolveBrowserBugHqConfig(serverOnly, { env: { APP_ENV: 'production', BUGHQ_KEY: 'env-server-key' } })).toBeNull()

    const warnings: string[] = []
    const leakedReadKey: MonitoringConfig = {
      browser: { bughq: { key: 'read-secret-xyz' } },
    }
    expect(resolveBrowserBugHqConfig(leakedReadKey, {
      env: { APP_ENV: 'production', BUGHQ_READ_KEY: 'read-secret-xyz' },
      onWarning: message => warnings.push(message),
    })).toBeNull()
    expect(warnings.some(w => w.includes('BUGHQ_READ_KEY'))).toBe(true)

    const leakedUploadToken: MonitoringConfig = {
      browser: { bughq: { key: 'upload-secret-xyz' } },
    }
    expect(resolveBrowserBugHqConfig(leakedUploadToken, {
      env: { APP_ENV: 'production', BUGHQ_UPLOAD_TOKEN: 'upload-secret-xyz' },
      onWarning: message => warnings.push(message),
    })).toBeNull()
  })

  it('resolves release from explicit config, BUGHQ_RELEASE, APP_RELEASE, or .stacks-release', () => {
    const dir = makeTempDir()
    const sha = 'a'.repeat(40)
    writeFileSync(join(dir, '.stacks-release'), `${sha}\n20261221-01\n`)

    const fromFile = resolveBrowserBugHqConfig(prodConfig, { cwd: dir, env: { APP_ENV: 'production' } })
    expect(fromFile?.release).toBe(sha)

    const fromEnv = resolveBrowserBugHqConfig(prodConfig, { cwd: dir, env: { APP_ENV: 'production', BUGHQ_RELEASE: 'v2.4.0' } })
    expect(fromEnv?.release).toBe('v2.4.0')
  })

  it('supports DSN parsing and returns only connect-src CSP origin (same-origin module script)', () => {
    const dsnConfig: MonitoringConfig = {
      browser: {
        bughq: {
          dsn: 'https://pub_dsn_key@errors.mapshq.com/mapshq',
        },
      },
    }
    const resolved = resolveBrowserBugHqConfig(dsnConfig, { env: { APP_ENV: 'production' } })
    expect(resolved?.key).toBe('pub_dsn_key')
    expect(resolved?.host).toBe('https://errors.mapshq.com')
    expect(resolved?.project).toBe('mapshq')
    expect(browserMonitoringCspSources(dsnConfig, { env: { APP_ENV: 'production' } })).toEqual({
      'connect-src': ['https://errors.mapshq.com'],
    })
    expect(browserMonitoringCspSources(dsnConfig, { env: { APP_ENV: 'local' } })).toEqual({})
  })
})

describe('injectBrowserMonitoringHead & script serving (#3727)', () => {
  it('injects a deferred same-origin module script tag before </head> with escaped route and never leaks server keys', async () => {
    const req = new Request('https://mapshq.example/checkout/step-2?token=secret_query')
    const injected = await injectBrowserMonitoringHead(req, htmlResponse(), prodConfig, { env: { APP_ENV: 'production' } })
    expect(injected).toBeDefined()

    const html = await injected!.text()
    expect(html).toContain('<script type="module" src="/_stacks/monitoring/bughq.js?v=')
    expect(html).toContain('data-stacks-monitoring="bughq"')
    expect(html).toContain('data-route="/checkout/step-2"')
    expect(html).not.toContain('secret_query')
    expect(html).not.toContain('server-key-do-not-leak')
    expect(html.indexOf('data-stacks-monitoring="bughq"')).toBeLessThan(html.indexOf('</head>'))

    // Idempotent: a page that already carries the tag is untouched.
    const second = await injectBrowserMonitoringHead(req, htmlResponse(html), prodConfig, { env: { APP_ENV: 'production' } })
    expect(second).toBeUndefined()
  })

  it('skips excluded paths, fragments, non-HTML, and non-200 responses, and preserves gzip responses', async () => {
    const withExcept: MonitoringConfig = {
      ...prodConfig,
      browser: { bughq: { ...prodConfig.browser!.bughq!, except: ['/dashboard/**'] } },
    }
    expect(injectsBrowserMonitoringHead(withExcept, '/dashboard/users', { env: { APP_ENV: 'production' } })).toBe(false)
    expect(injectsBrowserMonitoringHead(withExcept, '/pricing', { env: { APP_ENV: 'production' } })).toBe(true)

    expect(await injectBrowserMonitoringHead(
      new Request('https://mapshq.example/dashboard/users'),
      htmlResponse(),
      withExcept,
      { env: { APP_ENV: 'production' } },
    )).toBeUndefined()

    expect(await injectBrowserMonitoringHead(
      new Request('https://mapshq.example/pricing'),
      htmlResponse(PAGE_HTML, { 'x-stx-fragment': 'true' }),
      prodConfig,
      { env: { APP_ENV: 'production' } },
    )).toBeUndefined()

    expect(await injectBrowserMonitoringHead(
      new Request('https://mapshq.example/api/health'),
      Response.json({ ok: true }),
      prodConfig,
      { env: { APP_ENV: 'production' } },
    )).toBeUndefined()

    // Gzipped HTML response stays gzipped with the injected tag.
    const gzipped = new Response(gzipSync(Buffer.from(PAGE_HTML)), {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' },
    })
    const out = await injectBrowserMonitoringHead(
      new Request('https://mapshq.example/pricing'),
      gzipped,
      prodConfig,
      { env: { APP_ENV: 'production' } },
    )
    expect(out).toBeDefined()
    expect(out?.headers.get('content-encoding')).toBe('gzip')
    const decoded = gunzipSync(Buffer.from(await out!.arrayBuffer())).toString('utf8')
    expect(decoded).toContain('data-stacks-monitoring="bughq"')
  })

  it('serves the bundled browser script at /_stacks/monitoring/bughq.js with ETag / 304 support', async () => {
    const req = new Request(`https://mapshq.example${BROWSER_BUGHQ_SCRIPT_PATH}`)
    const res = handleBrowserBugHqScriptRequest(req, prodConfig, { env: { APP_ENV: 'production', BUGHQ_RELEASE: 'rel-1' } })
    expect(res?.status).toBe(200)
    expect(res?.headers.get('content-type')).toContain('application/javascript')
    const etag = res?.headers.get('etag')
    expect(etag).toBeTruthy()
    const body = await res!.text()
    expect(body).toContain('pub_browser_key_123')
    expect(body).toContain('rel-1')
    expect(body).not.toContain('server-key-do-not-leak')

    const cached = handleBrowserBugHqScriptRequest(
      new Request(`https://mapshq.example${BROWSER_BUGHQ_SCRIPT_PATH}`, { headers: { 'if-none-match': etag! } }),
      prodConfig,
      { env: { APP_ENV: 'production', BUGHQ_RELEASE: 'rel-1' } },
    )
    expect(cached?.status).toBe(304)

    // Off in local env.
    expect(handleBrowserBugHqScriptRequest(req, prodConfig, { env: { APP_ENV: 'local' } })).toBeNull()
  })
})

describe('generated browser runtime behavior (#3727)', () => {
  it('builds the page script from the package as an app installs it', async () => {
    // Bun finds the SDK for this TypeScript source where it does not for the
    // built JavaScript, so only the built file shows whether an app gets one.
    const dir = makeTempDir()
    symlinkSync(join(import.meta.dir, '../../../../../node_modules'), join(dir, 'node_modules'))
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, '../src/browser-bughq.ts')],
      outdir: join(dir, 'dist'),
      target: 'bun',
      packages: 'external',
    })
    expect(built.success).toBe(true)
    writeFileSync(join(dir, 'app.mjs'), `
      const { renderBrowserBugHqModule, resolveBrowserBugHqConfig } = await import('./dist/browser-bughq.js')
      const config = resolveBrowserBugHqConfig(${JSON.stringify(prodConfig)}, { env: { APP_ENV: 'production' } })
      console.log(renderBrowserBugHqModule(config).includes('pub_browser_key_123'))
    `)
    const run = Bun.spawnSync([process.execPath, 'app.mjs'], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })
    expect(run.stderr.toString()).toBe('')
    expect(run.stdout.toString().trim()).toBe('true')
  })

  it('captures uncaught errors & rejections, tags release & route (including SPA pushState), drops noise, and scrubs forms/keys', async () => {
    const resolved = resolveBrowserBugHqConfig({
      browser: {
        bughq: {
          key: 'pub_live_key',
          host: 'https://bughq.example',
          project: 'mapshq',
          release: 'sha-abcdef1234',
          heartbeat: false,
          offline: false,
          autoInstrument: { dom: true, navigation: true, fetch: false, xhr: false, console: false },
          scrubKeys: ['diagnosis'],
          tags: { surface: 'web' },
        },
      },
    }, { env: { APP_ENV: 'production' } })
    expect(resolved).not.toBeNull()

    const moduleSource = renderBrowserBugHqModule(resolved!)
    const dir = makeTempDir('stacks-bughq-runtime-')
    const modPath = join(dir, 'bughq-browser.mjs')
    const harnessPath = join(dir, 'harness.mjs')
    writeFileSync(modPath, moduleSource, 'utf8')

    // Execute the actual served ES module in a fresh child process with mocked browser globals.
    writeFileSync(harnessPath, `
      const listeners = { window: new Map(), document: new Map() }
      const add = (bag, type, fn) => {
        if (!bag.has(type)) bag.set(type, [])
        bag.get(type).push(fn)
      }
      const emit = (bag, type, event) => {
        for (const fn of bag.get(type) ?? []) fn(event)
      }

      const posted = []
      globalThis.location = {
        href: 'https://mapshq.example/checkout?token=secret_in_url',
        origin: 'https://mapshq.example',
        pathname: '/checkout',
      }
      globalThis.navigator = { userAgent: 'Mozilla/5.0 Chrome/130.0', onLine: true, language: 'en-US' }
      globalThis.history = {
        pushState(_state, _title, url) {
          if (typeof url === 'string') {
            globalThis.location.pathname = url.split('?')[0]
            globalThis.location.href = 'https://mapshq.example' + url
          }
        },
        replaceState() {},
      }
      const meta = (name, content) => ({ getAttribute: attr => attr === 'name' ? name : attr === 'content' ? content : null })
      let pageMeta = [
        meta('monitoring:tag:team', '42'),
        meta('monitoring:tag:surface', 'dashboard'),
        meta('monitoring:tag:route', '/spoofed'),
        meta('monitoring:tag:empty', ''),
      ]
      globalThis.document = {
        querySelectorAll: selector => selector === 'meta[name^="monitoring:tag:"]' ? pageMeta : [],
        title: 'Checkout',
        referrer: 'https://mapshq.example/login?token=ref_secret',
        addEventListener: (type, fn) => add(listeners.document, type, fn),
        removeEventListener: () => {},
        querySelector: (selector) => selector.includes('data-stacks-monitoring="bughq"')
          ? { getAttribute: (name) => name === 'data-route' ? '/checkout' : null }
          : null,
      }
      globalThis.window = {
        addEventListener: (type, fn) => add(listeners.window, type, fn),
        removeEventListener: () => {},
        fetch: globalThis.fetch,
      }
      globalThis.fetch = async (url, init) => {
        posted.push({ url: String(url), body: JSON.parse(String(init.body)) })
        return new Response(null, { status: 202 })
      }

      await import(${JSON.stringify(modPath)})

      // 1. Trigger a form click breadcrumb — input text must be redacted/dropped.
      emit(listeners.document, 'click', {
        target: { tagName: 'INPUT', id: 'card', className: 'field', textContent: '4111-1111-1111-1111' },
      })

      // 2. Noise: browser extension error + AbortError must be dropped.
      const extErr = new Error('extension crash')
      extErr.stack = 'Error: extension crash\\n    at chrome-extension://abcdef/content.js:1:1'
      emit(listeners.window, 'error', { error: extErr })

      const abortErr = new Error('The user aborted a request')
      abortErr.name = 'AbortError'
      emit(listeners.window, 'unhandledrejection', { reason: abortErr })

      // 3. Real uncaught error with secret in message & custom scrub key in extra.
      const realErr = new Error('Checkout failed for Bearer my_jwt_secret_12345')
      globalThis.__stacksBugHqClient.setExtra('diagnosis', 'sensitive-phi')
      globalThis.__stacksBugHqClient.setExtra('formData', { email: 'a@b.com' })
      globalThis.__stacksBugHqClient.setExtra('orderId', 42)
      emit(listeners.window, 'error', { error: realErr })

      // 4. SPA navigation updates the route tag, then unhandled rejection fires.
      globalThis.history.pushState({}, '', '/orders/99?api_key=leak')
      pageMeta = [meta('monitoring:tag:team', '43')]
      emit(listeners.window, 'unhandledrejection', { reason: new TypeError('Cannot read map layer') })

      await globalThis.__stacksBugHqClient.flush(1000)
      console.log('__HARNESS__' + JSON.stringify(posted))
    `, 'utf8')

    const child = Bun.spawnSync([process.execPath, 'run', harnessPath], {
      cwd: dir,
      env: process.env,
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
    const marker = child.stdout.toString().split('__HARNESS__')[1]
    expect(marker).toBeDefined()
    const posted = JSON.parse(marker!.trim()) as Array<{ url: string, body: Record<string, any> }>

    // Only the 2 real errors posted; extension error and AbortError were filtered out.
    expect(posted).toHaveLength(2)
    expect(posted[0]!.url).toBe('https://bughq.example/errors')

    const first = posted[0]!.body
    expect(first.key).toBe('pub_live_key')
    expect(first.release).toBe('sha-abcdef1234')
    expect(first.environment).toBe('production')
    // The page's own meta tags join the configured ones, but never replace the route.
    expect(first.tags).toMatchObject({ team: '42', surface: 'dashboard', route: '/checkout' })
    expect(first.tags).not.toHaveProperty('empty')
    expect(first.message).not.toContain('my_jwt_secret_12345')
    expect(first.url).not.toContain('secret_in_url')
    expect(first.contexts?.page?.referrer).not.toContain('ref_secret')
    expect(first.extra?.diagnosis).toBe('[REDACTED]')
    expect(first.extra?.formData).toBe('[REDACTED]')
    expect(first.extra?.orderId).toBe(42)

    const uiCrumb = (first.breadcrumbs ?? []).find((b: any) => b.type === 'ui')
    expect(uiCrumb).toBeDefined()
    expect(uiCrumb.data?.text).toBeUndefined()

    const second = posted[1]!.body
    expect(second.type).toBe('TypeError')
    // Read per event: the next page belongs to another team and sets no surface.
    expect(second.tags).toMatchObject({ team: '43', surface: 'web', route: '/orders/99' })
    expect(second.url).not.toContain('api_key=leak')
  })
})

describe('source maps: blocked publicly and uploaded at deploy (#3727)', () => {
  it('identifies .map paths to block from public serving', () => {
    expect(isBlockedSourceMapPath('/assets/app.js.map')).toBe(true)
    expect(isBlockedSourceMapPath('/assets/app.css.map?v=1')).toBe(true)
    expect(isBlockedSourceMapPath('/assets/app.js')).toBe(false)
    expect(isBlockedSourceMapPath('/maps')).toBe(false)
  })

  it('names each map by the script URL a stack frame carries', () => {
    expect(sourceMapScriptName('/app', '/app/public/assets/app.js.map')).toBe('assets/app.js')
    expect(sourceMapScriptName('/app', '/app/dist/chunk.js.map')).toBe('chunk.js')
    expect(sourceMapScriptName('/app', '/app/build/web/main.js.map', ['build/web/'])).toBe('main.js')
    expect(sourceMapScriptName('/app', '/app/other/main.js.map')).toBe('other/main.js')
  })

  it('collects and uploads gzipped .map files to BugHQ /api/debug-files with BUGHQ_UPLOAD_TOKEN', async () => {
    const root = makeTempDir('stacks-sourcemaps-')
    mkdirSync(join(root, 'public/assets'), { recursive: true })
    mkdirSync(join(root, 'dist'), { recursive: true })
    writeFileSync(join(root, 'public/assets/app.js.map'), JSON.stringify({ version: 3, sources: ['app.ts'] }))
    writeFileSync(join(root, 'dist/chunk.js.map'), JSON.stringify({ version: 3, sources: ['chunk.ts'] }))
    writeFileSync(join(root, 'public/assets/app.js'), 'console.log("ok")')

    expect(collectSourceMapFiles(root)).toHaveLength(2)

    // Missing token skips cleanly without throwing.
    const noToken = await uploadBrowserSourceMaps({
      root,
      config: prodConfig,
      release: 'rel-99',
      env: {},
    })
    expect(noToken.skipped).toBe(true)
    expect(noToken.uploaded).toBe(0)
    expect(noToken.message).toContain('BUGHQ_UPLOAD_TOKEN')

    // With token, gzips and POSTs each map to BugHQ.
    const sent: Array<{ url: string, auth: string | null, bytes: Uint8Array }> = []
    const uploaded = await uploadBrowserSourceMaps({
      root,
      config: prodConfig,
      release: 'rel-99',
      token: 'upload-token-secret',
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        sent.push({
          url: String(input),
          auth: headers.get('authorization'),
          bytes: new Uint8Array(init?.body as Uint8Array),
        })
        return new Response(null, { status: 200 })
      }) as typeof fetch,
    })

    expect(uploaded.skipped).toBe(false)
    expect(uploaded.uploaded).toBe(2)
    expect(uploaded.failed).toBe(0)
    expect(sent).toHaveLength(2)
    expect(sent[0]!.url).toBe('https://bughq.example/api/debug-files?kind=sourcemap&release=rel-99&file=chunk.js')
    expect(sent[1]!.url).toBe('https://bughq.example/api/debug-files?kind=sourcemap&release=rel-99&file=assets%2Fapp.js')
    expect(sent[0]!.auth).toBe('Bearer upload-token-secret')
    expect(JSON.parse(gunzipSync(sent[0]!.bytes).toString('utf8'))).toEqual({ version: 3, sources: ['chunk.ts'] })
  })

  it('wires browser BugHQ into both stx servers and blocks .map files in production-server.ts', () => {
    const devViews = readFileSync(join(import.meta.dir, '../../actions/src/dev/views.ts'), 'utf8')
    const prodServer = readFileSync(join(import.meta.dir, '../../buddy/src/production-server.ts'), 'utf8')
    const deployCmd = readFileSync(join(import.meta.dir, '../../buddy/src/commands/deploy.ts'), 'utf8')

    for (const source of [devViews, prodServer]) {
      expect(source).toContain('browserMonitoringCspSources')
      expect(source).toContain('handleBrowserBugHqScriptRequest')
      expect(source).toContain('injectBrowserMonitoringHead')
    }
    expect(prodServer).toContain(".endsWith('.map')")
    expect(deployCmd).toContain('uploadBrowserSourceMapsAfterDeploy')
  })
})
