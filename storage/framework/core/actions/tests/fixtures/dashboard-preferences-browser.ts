import { deepEqual } from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { processAppearanceBootstrapDirective } from '@stacksjs/stx/appearance-bootstrap'
import { patchDashboardPreferences } from '../../../../defaults/app/Actions/Dashboard/Settings/dashboard-preferences-store'
import { closeSharedBrowsers, launch, navigate } from '../../../testing/src/browser'
import { dashboardAssetRoutes } from '../../src/dashboard-assets'

if (import.meta.main) {
  const root = resolve(import.meta.dir, '../../../../../..')
  const defaults = join(root, 'storage/framework/defaults')
  const routes = dashboardAssetRoutes(defaults, root, () => 'local')
  const appearance = {
    storageKey: 'stacks-dashboard-appearance',
    appearance: { key: 'sidebarStyle', attribute: 'appearance', allowed: ['macos', 'arc'], default: 'macos' },
    colorMode: { key: 'colorMode', attribute: 'color-mode', default: 'system' },
  }

  const page = processAppearanceBootstrapDirective(`<html><head>
    <script src="/__deps/dashboard-preferences.js"></script>
    <script src="/__deps/dashboard-theme.js"></script>
  </head><body>
    @appearanceBootstrap(${JSON.stringify(appearance)})
    <main>Dashboard</main>
  </body></html>`, {})

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const asset = routes[new URL(request.url).pathname]
      return asset?.(request) ?? new Response(page, { headers: { 'content-type': 'text/html' } })
    },
  })
  try {
    for (const mode of ['dark', 'light'] as const) {
      await patchDashboardPreferences('local', {
        appearance: { sidebarStyle: 'arc', colorMode: mode, hiddenSections: [] },
        themes: { active: 'system-cleaner', installed: [] },
      })
      const browser = await launch()
      try {
        await browser.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
          source: `requestAnimationFrame(function checkPaint() {
            if (!document.querySelector('main')) return requestAnimationFrame(checkPaint)
            globalThis.firstDashboardPaint = {
              mode: document.documentElement.dataset.colorMode,
              theme: document.documentElement.dataset.dashboardTheme,
            }
          })`,
        })
        await navigate(browser.cdp, server.url.href)
        deepEqual(await browser.cdp.evaluate('globalThis.firstDashboardPaint'), { mode, theme: 'system-cleaner' })
      }
      finally { await browser.close() }
    }
    console.log('dashboard preference first paint OK')
  }
  finally {
    await closeSharedBrowsers()
    await server.stop(true)
  }
}
