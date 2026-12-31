import type { FSWatcher } from 'node:fs'
import type { ServeOptions } from 'bun-plugin-stx/serve'
import { createHash } from 'node:crypto'
import { existsSync, statSync, watch } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { dashboardAppIconPath } from './dashboard-app-icon'

// The dashboard's layouts share <main>. The app's UI router may target a
// different container or disable client navigation entirely.
export const dashboardRenderOptions: Pick<ServeOptions, 'router'> = { router: { container: 'main' } }

interface CachedAsset {
  body: string
  etag: string
}

function makeAsset(body: string): CachedAsset {
  const hash = createHash('sha256').update(body).digest('base64url').slice(0, 16)
  return { body, etag: `"${hash}"` }
}

function normalizeEtag(tag: string): string {
  return tag.trim().replace(/^W\//i, '')
}

function assetResponse(request: Request, asset: CachedAsset, contentType: string): Response {
  const ifNoneMatch = request.headers.get('if-none-match')
  const headers = {
    'content-type': contentType,
    'cache-control': 'no-cache',
    'etag': asset.etag,
  }
  const target = normalizeEtag(asset.etag)
  if (ifNoneMatch && ifNoneMatch.split(',').some(tag => normalizeEtag(tag) === target || tag.trim() === '*'))
    return new Response(null, { status: 304, headers })

  return new Response(asset.body, { headers })
}

export function dashboardAssetRoutes(
  defaultsRoot: string,
  projectRoot: string,
  resolvePreferenceViewer?: (request: Request) => Promise<'local' | number | undefined> | 'local' | number | undefined,
): Record<string, (request: Request) => Response | Promise<Response>> {
  let script: Promise<CachedAsset> | undefined
  let scriptMtime = 0
  let scriptLastChecked = 0
  let themeCss: Promise<CachedAsset> | undefined
  let themeCssKey = ''
  let themeCssLastChecked = 0
  let iconCss: Promise<CachedAsset> | undefined
  let iconCssInFlight: Promise<CachedAsset> | undefined
  let iconDirty = false
  const watchedIconDirs = new Map<string, FSWatcher>()
  let iconExitHookInstalled = false
  let iconLastChecked = 0
  let charts: Promise<CachedAsset> | undefined
  let analyticsFlow: Promise<CachedAsset> | undefined
  const isDev = process.env.NODE_ENV !== 'production' && process.env.APP_ENV !== 'production'
  const bootstrapEntry = join(defaultsRoot, 'views/dashboard/composables/dashboard-theme-bootstrap.ts')
  const themesEntry = join(defaultsRoot, 'views/dashboard/composables/dashboard-themes.ts')
  const projectThemeCss = join(projectRoot, 'resources/styles/dashboard-theme.css')
  const defaultThemeCss = join(defaultsRoot, 'styles/dashboard-theme.css')

  const iconDirs = [...new Set([
    join(defaultsRoot, 'views/dashboard'),
    join(projectRoot, 'resources/views/dashboard'),
    join(defaultsRoot, 'resources/components/Dashboard'),
    join(projectRoot, 'resources/components/Dashboard'),
    join(projectRoot, 'app/Models'),
    join(defaultsRoot, 'app/Models'),
    join(defaultsRoot, 'functions'),
    join(defaultsRoot, 'resources/functions'),
    join(projectRoot, 'resources/functions'),
    join(projectRoot, 'config'),
  ])]

  function ensureIconWatchers(): boolean {
    if (!isDev)
      return false

    for (const dir of iconDirs) {
      if (watchedIconDirs.has(dir) || !existsSync(dir))
        continue

      try {
        const watcher: FSWatcher = watch(dir, { recursive: true }, (_event, filename) => {
          if (!filename || /\.(?:stx|ts)$/i.test(String(filename)))
            iconDirty = true
        })
        watcher.on('error', () => {
          iconDirty = true
          try { watcher.close() }
          catch {}
          watchedIconDirs.delete(dir)
        })
        watcher.unref?.()
        watchedIconDirs.set(dir, watcher)
      }
      catch { /* best-effort watcher */ }
    }

    if (!iconExitHookInstalled && watchedIconDirs.size > 0) {
      iconExitHookInstalled = true
      process.once('exit', () => {
        for (const watcher of watchedIconDirs.values()) {
          try { watcher.close() }
          catch {}
        }

        watchedIconDirs.clear()
      })
    }

    return watchedIconDirs.size === iconDirs.filter(dir => existsSync(dir)).length && watchedIconDirs.size > 0
  }

  function bootstrapMtime(): number {
    let max = 0

    for (const entry of [bootstrapEntry, themesEntry,
      join(defaultsRoot, 'views/dashboard/composables/dashboard-preferences.ts'),
      join(defaultsRoot, 'views/dashboard/composables/dashboard-preferences-cache.ts'),
    ]) {
      try {
        const mtime = statSync(entry).mtimeMs
        if (mtime > max)
          max = mtime
      }
      catch { /* ignore missing */ }
    }

    return max
  }

  async function scanIconFiles(): Promise<string[]> {
    const glob = new Bun.Glob('**/*.{stx,ts}')
    const files: string[] = []

    for (const dir of iconDirs) {
      if (!existsSync(dir))
        continue

      for await (const file of glob.scan({ cwd: dir, absolute: true })) {
        files.push(file)
      }
    }

    return files
  }

  async function bundleCharts(): Promise<CachedAsset> {
    const result = await Bun.build({
      entrypoints: [Bun.resolveSync('@stacksjs/charts', import.meta.dir)],
      target: 'browser',
      format: 'esm',
      minify: true,
    })
    const output = result.outputs[0]
    if (!result.success || !output)
      throw new Error('Could not build the dashboard chart library.')

    return makeAsset(await output.text())
  }

  async function bundleBootstrap(): Promise<CachedAsset> {
    scriptMtime = bootstrapMtime()
    scriptLastChecked = Date.now()
    const result = await Bun.build({
      entrypoints: [bootstrapEntry],
      target: 'browser',
      format: 'iife',
      minify: true,
    })
    const output = result.outputs[0]
    if (!result.success || !output)
      throw new Error('Could not build the dashboard theme bootstrap.')

    const { installBrandTheme } = await import(join(defaultsRoot, 'resources/functions/dashboard/brand.ts')) as { installBrandTheme: () => string }
    return makeAsset(installBrandTheme() + await output.text())
  }

  function resolveThemeCssStat(): { path: string, key: string } {
    const chosen = existsSync(projectThemeCss) ? projectThemeCss : defaultThemeCss

    try {
      const stats = statSync(chosen)
      return { path: chosen, key: `${chosen}:${stats.mtimeMs}:${stats.size}` }
    }
    catch {
      return { path: chosen, key: `${chosen}:0:0` }
    }
  }

  async function readThemeCss(resolved = resolveThemeCssStat()): Promise<CachedAsset> {
    themeCssKey = resolved.key
    themeCssLastChecked = Date.now()
    const text = await Bun.file(resolved.path).text()
    return makeAsset(text)
  }

  // Dynamic Iconify bindings need a stylesheet that includes framework and
  // userland navigation icons before the client renders the link cards.
  async function buildIconCss(): Promise<CachedAsset> {
    ensureIconWatchers()
    iconDirty = false
    iconLastChecked = Date.now()
    const { generateCss } = await import('@stacksjs/stx')
    const files = await scanIconFiles()
    const icons = new Set<string>()
    const BATCH = 16

    for (let i = 0; i < files.length; i += BATCH) {
      const slice = files.slice(i, i + BATCH)
      const contents = await Promise.all(slice.map(file => Bun.file(file).text().catch(() => '')))

      for (const text of contents) {
        for (const match of text.matchAll(/\bi-[a-z][a-z0-9]*(?:-[a-z0-9]+)+/g))
          icons.add(match[0])
      }
    }

    const css = icons.size ? await generateCss(`<div class="${[...icons].join(' ')}"></div>`, projectRoot) : ''
    return makeAsset(css)
  }

  return {
    '/__deps/dashboard-app.json': async (request) => {
      const { config, overridesReady } = await import('@stacksjs/config')
      await overridesReady
      const { name: appName, url } = config.app ?? {}
      const name = typeof appName === 'string' ? appName.trim() : ''
      const viewer = await resolvePreferenceViewer?.(request)
      const { dashboardOnboardingDevices } = await import(join(defaultsRoot, 'resources/functions/dashboard/onboarding-devices.ts'))
      const devices = dashboardOnboardingDevices(viewer, url)
      return Response.json({ name, devices }, { headers: { 'Cache-Control': 'private, no-store' } })
    },
    '/__deps/dashboard-app-icon.png': async (request) => {
      const path = await dashboardAppIconPath(defaultsRoot, projectRoot, new URL(request.url).searchParams.get('icon') ?? undefined)
      return path
        ? new Response(Bun.file(path), { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' } })
        : new Response(null, { status: 404 })
    },
    '/__deps/charts.js': async (request) => {
      charts ??= bundleCharts()

      try {
        return assetResponse(request, await charts, 'text/javascript; charset=utf-8')
      }
      catch (error) {
        charts = undefined
        throw error
      }
    },
    '/__deps/analytics-flow.svg': async (request) => {
      analyticsFlow ??= import('./dashboard-analytics-flow').then(({ dashboardAnalyticsFlow }) => makeAsset(dashboardAnalyticsFlow()))

      try {
        return assetResponse(request, await analyticsFlow, 'image/svg+xml; charset=utf-8')
      }
      catch (error) {
        analyticsFlow = undefined
        throw error
      }
    },
    '/__deps/dashboard-icons.css': async (request) => {
      if (isDev && iconCss && !iconCssInFlight) {
        const allWatched = ensureIconWatchers()

        if (iconDirty || (!allWatched && Date.now() - iconLastChecked > 15_000)) {
          iconDirty = false
          iconCssInFlight = buildIconCss().finally(() => {
            iconCssInFlight = undefined
          })
          iconCss = iconCssInFlight
        }
      }

      if (!iconCss) {
        iconCssInFlight ??= buildIconCss().finally(() => {
          iconCssInFlight = undefined
        })
        iconCss = iconCssInFlight
      }

      try {
        return assetResponse(request, await iconCss, 'text/css; charset=utf-8')
      }
      catch (error) {
        iconCss = undefined
        throw error
      }
    },
    // This request-scoped data stays outside STX's shared render cache.
    '/__deps/dashboard-preferences.js': async (request) => {
      const headers = {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'private, no-store',
        'cross-origin-resource-policy': 'same-origin',
        'x-content-type-options': 'nosniff',
      }
      if (request.headers.get('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')
        return new Response(null, { status: 403, headers })

      try {
        const viewer = await resolvePreferenceViewer?.(request)
        if (viewer === undefined)
          return new Response('globalThis.__stacksDashboardPreferenceSeed = null;', { headers })

        const { readDashboardPreferences } = await import(
          join(defaultsRoot, 'app/Actions/Dashboard/Settings/dashboard-preferences-store.ts')
        )
        const value = await readDashboardPreferences(viewer, projectRoot)
        return new Response(`globalThis.__stacksDashboardPreferenceSeed = ${JSON.stringify(value)};`, { headers })
      }
      catch {
        // If storage or the DB is unavailable keep the last cached appearance.
        return new Response(null, { status: 503, headers })
      }
    },
    '/__deps/dashboard-theme.js': async (request) => {
      if (isDev && script && Date.now() - scriptLastChecked > 1_000) {
        scriptLastChecked = Date.now()
        const mtime = bootstrapMtime()
        if (mtime !== scriptMtime)
          script = bundleBootstrap()
      }

      script ??= bundleBootstrap()

      try {
        return assetResponse(request, await script, 'text/javascript; charset=utf-8')
      }
      catch (error) {
        script = undefined
        throw error
      }
    },
    '/__deps/dashboard-theme.css': async (request) => {
      if (isDev && themeCss && Date.now() - themeCssLastChecked > 1_000) {
        themeCssLastChecked = Date.now()
        const resolved = resolveThemeCssStat()
        if (resolved.key !== themeCssKey)
          themeCss = readThemeCss(resolved)
      }

      themeCss ??= readThemeCss()

      try {
        return assetResponse(request, await themeCss, 'text/css; charset=utf-8')
      }
      catch (error) {
        themeCss = undefined
        throw error
      }
    },
  }
}
