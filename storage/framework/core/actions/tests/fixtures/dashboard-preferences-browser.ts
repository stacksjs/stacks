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
  const styles = await Promise.all([
    'views/dashboard/layouts/default.stx',
    'resources/components/Dashboard/UI/Modal.stx',
    'resources/components/Dashboard/UI/Drawer.stx',
  ].map(async file => (await Bun.file(join(defaults, file)).text()).match(/<style>[\s\S]*?<\/style>/)?.[0] ?? ''))
  const appearance = {
    storageKey: 'stacks-dashboard-appearance',
    appearance: { key: 'sidebarStyle', attribute: 'appearance', allowed: ['macos', 'arc'], default: 'macos' },
    colorMode: { key: 'colorMode', attribute: 'color-mode', default: 'system' },
  }

  const page = processAppearanceBootstrapDirective(`<html><head>
    <link rel="icon" data-dashboard-app-icon href="/images/logos/favicon.svg">
    <link rel="stylesheet" href="/__deps/dashboard-theme.css">
    ${styles.join('\n')}
    <script src="/__deps/dashboard-preferences.js"></script>
    <script src="/__deps/dashboard-theme.js"></script>
  </head><body>
    @appearanceBootstrap(${JSON.stringify(appearance)})
    <div data-dashboard-web-sidebar><aside data-stx-sidebar style="width: 250px">Sidebar</aside></div>
    <main data-stx-content>Dashboard</main>
    <dialog class="dashboard-modal-dialog dashboard-modal-layer"><div data-dashboard-overlay="modal">Modal</div></dialog>
    <dialog class="dashboard-drawer-dialog dashboard-modal-layer"><section data-dashboard-overlay="drawer">Drawer</section></dialog>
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
      const animation = mode === 'dark' ? 'snappy' : 'off'
      await patchDashboardPreferences('local', {
        appearance: { sidebarStyle: 'arc', colorMode: mode, hiddenSections: [], animation, appIcon: mode === 'dark' ? 'glacier' : 'midnight' },
        themes: { light: 'system-cleaner', dark: 'original', installed: [], tint: false },
      })
      const browser = await launch()
      try {
        await browser.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
          source: `requestAnimationFrame(function checkPaint() {
            if (!document.querySelector('main')) return requestAnimationFrame(checkPaint)
            globalThis.firstDashboardPaint = {
              mode: document.documentElement.dataset.colorMode,
              theme: document.documentElement.dataset.dashboardTheme,
              motion: document.documentElement.dataset.dashboardMotion,
              layout: document.documentElement.dataset.dashboardLayout ?? null,
              tint: document.documentElement.dataset.dashboardTint,
              scheme: getComputedStyle(document.documentElement).colorScheme,
              palette: document.documentElement.style.getPropertyValue('--dashboard-canvas'),
              icon: document.querySelector('link[rel=icon]').getAttribute('href'),
            }
          })`,
        })
        await navigate(browser.cdp, server.url.href)
        deepEqual(await browser.cdp.evaluate('globalThis.firstDashboardPaint'), {
          mode,
          theme: mode === 'light' ? 'system-cleaner' : 'original',
          motion: animation,
          layout: mode === 'light' ? 'inset' : null,
          tint: 'false',
          scheme: mode,
          palette: mode === 'light' ? 'light-dark(#f5f5f7, #121318)' : '',
          icon: mode === 'dark' ? '/__deps/dashboard-app-icon.png?icon=glacier' : '/__deps/dashboard-app-icon.png?icon=midnight',
        })
        if (mode === 'light') {
          const timings = [
            { motion: 'natural', sidebar: '0.3s', open: '0.22s', close: '0.16s' },
            { motion: 'snappy', sidebar: '0.17s', open: '0.125s', close: '0.09s' },
            { motion: 'off', sidebar: '0s', open: '0s', close: '0s' },
          ]
          for (const reduce of [false, true]) {
            await browser.cdp.send('Emulation.setEmulatedMedia', {
              features: [{ name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' }],
            })
            for (const timing of timings) {
              const result = await browser.cdp.evaluate(`(() => {
                document.documentElement.dataset.dashboardMotion = ${JSON.stringify(timing.motion)};
                const sidebar = document.querySelector('[data-stx-sidebar]');
                const main = document.querySelector('[data-stx-content]');
                const slide = ['0px', '250px'].map(width => {
                  sidebar.style.width = width;
                  main.style.setProperty('--stx-sidebar-width', width);
                  return [getComputedStyle(sidebar).transitionDuration, getComputedStyle(main).transitionDuration];
                });
                const overlays = ['modal', 'drawer'].map(type => {
                  const dialog = document.querySelector('.dashboard-' + type + '-dialog');
                  const panel = dialog.querySelector('[data-dashboard-overlay]');
                  dialog.showModal();
                  const open = getComputedStyle(panel).animationDuration;
                  dialog.close();
                  const leaving = 'dashboard-' + type + '-leave-active';
                  dialog.classList.add(leaving);
                  const close = getComputedStyle(panel).transitionDuration.split(', ')[0];
                  dialog.classList.remove(leaving);
                  return [open, close];
                });
                return { slide, overlays };
              })()`)
              const width = reduce ? '0s' : timing.sidebar
              const open = reduce ? '0s' : timing.open
              const close = reduce ? '0s' : timing.close
              deepEqual(result, {
                slide: [[width, width], [width, width]],
                overlays: [[open, close], [open, close]],
              }, `${timing.motion} with Reduce Motion ${reduce ? 'on' : 'off'}`)
              console.log('measured dashboard motion', { mode: timing.motion, reduce, result })
            }
          }
        }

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
