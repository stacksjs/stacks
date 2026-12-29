/** Dashboard appearance applies immediately, survives reload, and follows sidebar navigation. */
import type { Cdp } from '@stacksjs/testing/browser'
import type { DashboardE2E } from './harness'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { click, connect, navigate, waitFor } from '@stacksjs/testing/browser'
import { join } from 'node:path'
import { dashboardE2EAvailable, signIn, startDashboardE2E } from './harness'

/** What a dashboard starts on, and what deleting a theme or a reset returns to. */
const startingTheme = 'stacks-studio'

interface DashboardTarget {
  id: string
  url: string
  webSocketDebuggerUrl: string
}

describe.skipIf(!dashboardE2EAvailable)('appearance settings', () => {
  let e2e: DashboardE2E | undefined

  beforeAll(async () => {
    e2e = await startDashboardE2E()
    await signIn(e2e)
  }, 180_000)

  afterAll(async () => {
    await e2e?.close()
  })

  test('the sidebar style and color mode apply at once and survive a reload', async () => {
    const { cdp } = e2e!.browser
    // The system theme is set here, not taken from the machine: headless Chrome
    // reported dark on a Mac and light on the Linux CI runner, which failed this
    // there before it checked anything. With the system dark, System starts dark
    // and choosing Light is an explicit choice over the system's.
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] })
    await openAppearance(cdp, e2e!.origin)
    expect(await root(cdp)).toEqual({ appearance: 'macos', colorMode: 'system', dark: true })

    await click(cdp, 'button[aria-pressed]:has([data-style="arc"])')
    await click(cdp, { selector: '[aria-label="Color mode"] button', text: 'Light' })
    await waitFor(async () => {
      const now = await root(cdp)
      return now.appearance === 'arc' && now.colorMode === 'light' && !now.dark ? now : null
    }, 5_000, { label: 'Arc and Light on the page' })
    expect(await pressed(cdp, 'Arc')).toBe('true')
    expect(await pressed(cdp, 'Light')).toBe('true')

    // Another page, opened fresh, is drawn the same way.
    await navigate(cdp, `${e2e!.origin}/models/team`)
    expect(await root(cdp)).toEqual({ appearance: 'arc', colorMode: 'light', dark: false })
    await openAppearance(cdp, e2e!.origin)
    expect(await pressed(cdp, 'Arc')).toBe('true')
    expect(await pressed(cdp, 'Light')).toBe('true')

    await click(cdp, { selector: 'button', text: 'Reset to defaults' })
    await confirmDialog(cdp, 'Reset to defaults')
    await waitFor(async () => {
      const now = await root(cdp)
      return now.appearance === 'macos' && now.colorMode === 'system' && now.dark ? now : null
    }, 5_000, { label: 'the defaults back on the page' })
  }, 120_000)

  test('The Original uses the chosen color scheme on overview surfaces and sidebar controls', async () => {
    const { cdp } = e2e!.browser
    const origin = e2e!.origin
    for (const { system, mode, panel, field } of [
      { system: 'light', mode: 'Dark', panel: 'rgb(24, 25, 31)', field: 'rgb(37, 39, 46)' },
      { system: 'dark', mode: 'Light', panel: 'rgb(255, 255, 255)', field: 'rgb(255, 255, 255)' },
    ]) {
      await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: system }] })
      await openAppearance(cdp, origin)
      await selectThemePair(cdp, 'original')
      await click(cdp, { selector: '[aria-label="Color mode"] button', text: mode })
      await navigate(cdp, origin)
      const appearance = await cdp.evaluate(`(() => {
        const panel = document.querySelector('section.overview-panel')
        const sidebar = document.querySelector('[data-stx-sidebar]')
        return {
          colorScheme: getComputedStyle(document.documentElement).colorScheme,
          panel: getComputedStyle(panel).backgroundColor,
          sidebarAccent: getComputedStyle(sidebar).getPropertyValue('--stx-sidebar-accent').trim(),
        }
      })()`)
      expect(appearance).toEqual({
        colorScheme: mode.toLowerCase(),
        panel,
        sidebarAccent: 'light-dark(#0863ce, #216cdf)',
      })
      await navigate(cdp, `${origin}/jobs/history`)
      expect(await cdp.evaluate(`getComputedStyle(document.querySelector('select[data-dashboard-field]')).backgroundColor`)).toBe(field)
      expect(await cdp.evaluate(`Boolean(document.querySelector('main table thead'))`)).toBe(true)
    }
    await openAppearance(cdp, origin)
    await click(cdp, { selector: 'button', text: 'Reset to defaults' })
    await confirmDialog(cdp, 'Reset to defaults')
  }, 120_000)

  test('System Cleaner opens designed section indexes from flat links and home cards', async () => {
    const { cdp } = e2e!.browser
    const origin = e2e!.origin
    await openAppearance(cdp, origin)
    await selectThemePair(cdp, 'system-cleaner')
    await navigate(cdp, origin)
    const appLink = '[data-dashboard-section-sidebar] [href="/sections/app"]'
    const appCard = '[data-dashboard-section-overview] [data-dashboard-navigation-card][href="/sections/app"]'
    await waitFor(() => cdp.evaluate(`!!document.querySelector('${appCard}')`), 5_000)
    expect(await cdp.evaluate(`document.querySelector('${appLink}')?.getClientRects().length`)).toBe(1)
    expect(await cdp.evaluate(`[...document.querySelectorAll('[data-sidebar-section-header], [data-sidebar-disclosure]')].some(element => element.getClientRects().length > 0)`)).toBe(false)

    const metrics = await cdp.evaluate(`(() => {
      const panel = document.querySelector('[data-dashboard-metrics]')
      return { background: getComputedStyle(panel).backgroundColor, border: getComputedStyle(panel).borderTopWidth }
    })()`)
    expect(metrics).toEqual({ background: 'rgba(0, 0, 0, 0)', border: '0px' })

    await click(cdp, appLink)
    await waitFor(() => cdp.evaluate(`location.pathname === '/sections/app' && document.querySelector('h1')?.textContent.trim() === 'App'`), 10_000)
    expect(await cdp.evaluate(`document.querySelector('${appLink}')?.getAttribute('aria-current')`)).toBe('page')

    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('[data-dashboard-section-primary][href="/deployments"]'))`), 10_000)
    expect(await cdp.evaluate(`document.querySelector('.dashboard-section-intro p')?.textContent`)).toContain('Ship changes')
    const appGradient = await cdp.evaluate<string>('getComputedStyle(document.body).backgroundImage')
    expect(appGradient).toContain('gradient')
    await click(cdp, '[data-dashboard-destination][href="/jobs/history"]')
    await waitFor(() => cdp.evaluate(`location.pathname === '/jobs/history' && document.querySelector('${appLink}')?.getAttribute('aria-current') === 'location'`), 10_000)

    await navigate(cdp, origin)
    await click(cdp, appCard)
    await waitFor(() => cdp.evaluate(`location.pathname === '/sections/app' && !!document.querySelector('[data-dashboard-section-primary][href="/deployments"]')`), 10_000)

    await click(cdp, '[data-dashboard-section-sidebar] [href="/sections/data"]')
    await waitFor(() => cdp.evaluate(`location.pathname === '/sections/data' && !!document.querySelector('[data-dashboard-section-primary][href="/models"]')`), 10_000)
    expect(await cdp.evaluate('getComputedStyle(document.body).backgroundImage')).not.toBe(appGradient)

    await openAppearance(cdp, origin)
    await selectThemePair(cdp, 'original')
    await navigate(cdp, origin)
    expect(await cdp.evaluate(`[...document.querySelectorAll('[data-sidebar-section-header')].some(element => element.getClientRects().length > 0)`)).toBe(true)
  }, 120_000)

  test('both themes fit a narrow dashboard and System Cleaner keeps its overview readable', async () => {
    const { cdp } = e2e!.browser
    const { origin } = e2e!
    try {
      for (const id of ['original', 'system-cleaner']) {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
        await openAppearance(cdp, origin)
        await selectThemePair(cdp, id)
        await click(cdp, { selector: '[aria-label="Color mode"] button', text: 'Light' })
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 760, deviceScaleFactor: 1, mobile: true })
        await navigate(cdp, origin)
        await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('[data-dashboard-stat-icon]'))`), 10_000)
        const layout = await cdp.evaluate<{ fits: boolean, columns: number }>(`({
          fits: document.documentElement.scrollWidth === innerWidth,
          columns: getComputedStyle(document.querySelector('.overview-metrics')).gridTemplateColumns.split(' ').length,
        })`)
        expect(layout).toEqual({ fits: true, columns: 2 })

        if (id === 'system-cleaner') {
          const sectionSize = await cdp.evaluate<number>(`document.querySelector('[data-dashboard-section-overview] [data-dashboard-navigation-card]').getBoundingClientRect().height`)
          expect(sectionSize).toBeLessThan(85)
          expect(await cdp.evaluate(`getComputedStyle(document.querySelector('[data-dashboard-stat-icon]')).color`)).toBe('rgb(255, 255, 255)')

          const healthy = '[data-dashboard-badge="success"]'
          await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${healthy}'))`), 10_000)
          expect(await cdp.evaluate(`getComputedStyle(document.querySelector('${healthy}')).color`)).toBe('rgb(185, 245, 210)')

          const menu = 'button[aria-label="Open dashboard navigation"]'
          await click(cdp, menu)
          await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('[role="dialog"][aria-label="Dashboard navigation"] [href="/sections/data"]'))`), 5_000)
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
          await waitFor(() => cdp.evaluate(`document.activeElement === document.querySelector('${menu}') && !document.querySelector('[role="dialog"][aria-label="Dashboard navigation"]')`), 5_000)
        }
      }
    }
    finally {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
      await openAppearance(cdp, origin)
      await click(cdp, { selector: 'button', text: 'Reset to defaults' })
      await confirmDialog(cdp, 'Reset to defaults')
    }
  }, 120_000)

  test('System Cleaner section pages update when the system appearance changes', async () => {
    const { cdp } = e2e!.browser
    const { origin } = e2e!
    try {
      await openAppearance(cdp, origin)
      await selectThemePair(cdp, 'system-cleaner')
      await click(cdp, { selector: '[aria-label="Color mode"] button', text: 'Auto' })
      const setSystemAppearance = (value: 'light' | 'dark') => cdp.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value }],
      })
      await setSystemAppearance('light')
      await navigate(cdp, `${origin}/sections/data`)
      const before = await cdp.evaluate<string>('getComputedStyle(document.body).backgroundImage')
      await setSystemAppearance('dark')
      await waitFor(async () => (await root(cdp)).dark, 5_000)
      expect(await cdp.evaluate('getComputedStyle(document.body).backgroundImage')).not.toBe(before)
    }
    finally {
      await openAppearance(cdp, origin)
      await click(cdp, { selector: 'button', text: 'Reset to defaults' })
      await confirmDialog(cdp, 'Reset to defaults')
    }
  }, 120_000)

  test('independent theme palettes and tint survive first paint and sidebar navigation on desktop and phone', async () => {
    const { cdp } = e2e!.browser
    const { origin } = e2e!
    const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `requestAnimationFrame(function firstPaint() {
        const content = document.querySelector('[data-dashboard-content]')
        if (!content) return requestAnimationFrame(firstPaint)
        const { dashboardTheme, dashboardLayout, dashboardTint } = document.documentElement.dataset
        globalThis.firstThemePaint = {
          dashboardTheme, dashboardLayout: dashboardLayout ?? null, dashboardTint,
          scheme: getComputedStyle(document.documentElement).colorScheme,
          palette: document.documentElement.style.getPropertyValue('--dashboard-canvas'),
        }
      })`,
    })
    const system = (value: 'light' | 'dark') => cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value }],
    })
    try {
      for (const width of [1280, 390]) {
        const mobile = width === 390
        await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 840, deviceScaleFactor: 1, mobile })
        await system('dark')
        await openAppearance(cdp, origin)
        await click(cdp, '[data-theme-side="dark"] [data-theme-id="original"]')
        await click(cdp, '[data-theme-side="light"] [data-theme-id="system-cleaner"]')
        expect(await cdp.evaluate(`document.querySelector('[data-theme-side="dark"] [data-theme-id="original"]').getAttribute('aria-pressed')`)).toBe('true')
        expect(await cdp.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true)

        for (const [mode, theme, layout] of [
          ['Auto', 'original', null],
          ['Light', 'system-cleaner', 'inset'],
          ['Dark', 'original', null],
        ] as const) {
          await click(cdp, { selector: '[aria-label="Color mode"] button', text: mode })
          await waitFor(() => cdp.evaluate(`document.documentElement.dataset.dashboardTheme === ${JSON.stringify(theme)}`), 5_000)
          expect(await pressed(cdp, mode)).toBe('true')
          await navigate(cdp, origin)
          expect(await cdp.evaluate('globalThis.firstThemePaint')).toEqual({
            dashboardTheme: theme, dashboardLayout: layout, dashboardTint: 'true',
            scheme: layout ? 'light' : 'dark', palette: layout ? 'light-dark(#f5f5f7, #121318)' : '',
          })
          if (mode === 'Auto') {
            await system('light')
            await waitFor(() => cdp.evaluate(`document.documentElement.dataset.dashboardNavigation === 'sections'`), 5_000)
            await system('dark')
            await waitFor(() => cdp.evaluate(`document.documentElement.dataset.dashboardTheme === 'original'`), 5_000)
          }

          if (mobile)
            await click(cdp, 'button[aria-label="Open dashboard navigation"]')
          const sidebar = mobile ? '[data-dashboard-mobile-sidebar]' : '[data-dashboard-web-sidebar]'
          const destination = theme === 'original' ? '/actions' : '/sections/data'
          const link = `${sidebar} a[href="${destination}"]`
          await waitFor(() => cdp.evaluate(`[...document.querySelectorAll(${JSON.stringify(link)})].some(link => link.getClientRects().length > 0)`), 5_000)
          await cdp.evaluate('globalThis.themeNavigationMarker = true')
          await click(cdp, link)
          await waitFor(() => cdp.evaluate(`location.pathname === ${JSON.stringify(destination)}`), 5_000)
          expect(await cdp.evaluate('globalThis.themeNavigationMarker')).toBe(true)
          expect(await cdp.evaluate('document.documentElement.dataset.dashboardTheme')).toBe(theme)
          await openAppearance(cdp, origin)
        }

        await click(cdp, { selector: '[aria-label="Color mode"] button', text: 'Light' })
        await click(cdp, 'button[role="switch"][aria-label="Tint with theme"]')
        await navigate(cdp, origin)
        expect(await cdp.evaluate('globalThis.firstThemePaint')).toEqual({
          dashboardTheme: 'system-cleaner', dashboardLayout: 'inset', dashboardTint: 'false',
          scheme: 'light', palette: 'light-dark(#f5f5f7, #121318)',
        })
        expect(await cdp.evaluate(`getComputedStyle(document.querySelector('[data-dashboard-content]')).backgroundImage.includes('gradient')`)).toBe(true)
        expect(await cdp.evaluate(`getComputedStyle(document.querySelector('[data-stx-sidebar]')).backgroundColor`)).toBe('rgb(242, 242, 244)')
        await openAppearance(cdp, origin)
        await click(cdp, 'button[role="switch"][aria-label="Tint with theme"]')
      }
    }
    finally {
      await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
      await openAppearance(cdp, origin)
      await click(cdp, { selector: 'button', text: 'Reset to defaults' })
      await confirmDialog(cdp, 'Reset to defaults')
    }
  }, 120_000)

  test('inset dashboard themes start new pages at the top and restore scroll on Back', async () => {
    const { cdp } = e2e!.browser
    const { origin } = e2e!
    const scroll = `(document.querySelector('[data-stx-scroll="dashboard"]') ?? document.querySelector('[data-dashboard-content]'))`
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 740, deviceScaleFactor: 1, mobile: false })
    try {
      for (const { theme, link, path } of [
        { theme: 'system-cleaner', link: '[data-dashboard-section-sidebar] [href="/sections/app"]', path: '/sections/app' },
        // A page that sits in the tree itself. Job History moved into the
        // collapsed Jobs dropdown, where there is nothing to click until it opens.
        { theme: 'original', link: '[data-dashboard-sidebar-tree] [href="/queue"]', path: '/queue' },
      ]) {
        await openAppearance(cdp, origin)
        await selectThemePair(cdp, theme)
        if (theme === 'original')
          await click(cdp, 'button[aria-pressed]:has([data-style="arc"])')
        await navigate(cdp, origin)
        await waitFor(() => cdp.evaluate(`${scroll}.scrollHeight - ${scroll}.clientHeight > 200`), 10_000)
        const top = await cdp.evaluate<number>(`(${scroll}.scrollTop = 200, ${scroll}.scrollTop)`)
        expect(top).toBe(200)

        await click(cdp, link)
        await waitFor(() => cdp.evaluate(`location.pathname === '${path}'`), 10_000)
        expect(await cdp.evaluate(`${scroll}.scrollTop`)).toBe(0)

        await cdp.evaluate('history.back()')
        await waitFor(() => cdp.evaluate(`location.pathname === '/' && ${scroll}.scrollTop === ${top}`), 10_000, { label: 'the previous dashboard scroll position' })
      }
    }
    finally {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
      await openAppearance(cdp, origin)
      await click(cdp, { selector: 'button', text: 'Reset to defaults' })
      await confirmDialog(cdp, 'Reset to defaults')
    }
  }, 120_000)

  test('searches bundled themes by description and previews their light and dark palettes', async () => {
    const { cdp } = e2e!.browser
    await openAppearance(cdp, e2e!.origin)
    const preview = (side: string) => `[data-theme-side="${side}"] [data-theme-id="stacks-limestone"] .dashboard-theme-preview`
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(preview('dark'))}))`), 5_000)
    expect(await cdp.evaluate(`['light', 'dark'].map(side =>
      getComputedStyle(document.querySelector('[data-theme-side="' + side + '"] [data-theme-id="stacks-limestone"] .dashboard-theme-preview')).backgroundColor
    )`)).toEqual(['rgb(231, 228, 223)', 'rgb(32, 31, 29)'])
    const search = '#dashboard-theme-search'
    await click(cdp, search)
    await cdp.send('Input.insertText', { text: 'sea-glass' })
    await waitFor(() => cdp.evaluate(`Array.from(document.querySelectorAll('button[data-theme-id]'), button => button.dataset.themeId).join(',') === 'stacks-deep-sound,stacks-deep-sound'`), 5_000)
    await cdp.send('Input.insertText', { text: '-missing' })
    await waitFor(() => cdp.evaluate(`document.body.innerText.includes('No themes match your search.')`), 5_000)
    expect(await cdp.evaluate(`document.querySelectorAll('button[data-theme-id]').length`)).toBe(0)
  }, 120_000)

  test('selects, imports, updates and removes themes across real dashboard pages', async () => {
    const { cdp } = e2e!.browser
    const origin = e2e!.origin

    await openAppearance(cdp, origin)
    await waitFor(() => cdp.evaluate(`!!document.querySelector('[data-theme-id="system-cleaner"]')`), 10_000)
    expect(await pressed(cdp, 'Studio')).toBe('true')
    // The Original is the one that offers a starter file.
    await selectThemePair(cdp, 'original')
    await waitFor(() => cdp.evaluate(`!!document.querySelector('a[download="my-dashboard.json"]')`), 5_000)
    expect(await pressed(cdp, 'The Original')).toBe('true')
    const starterUrl = await cdp.evaluate<string>(`document.querySelector('a[download="my-dashboard.json"]')?.href`)
    expect(starterUrl).toStartWith('data:application/json;')
    const starter = JSON.parse(decodeURIComponent(starterUrl.slice(starterUrl.indexOf(',') + 1)))

    await selectThemePair(cdp, 'system-cleaner')
    await waitFor(() => themeApplied(cdp, 'system-cleaner', 0), 5_000)
    expect(await pressed(cdp, 'System Cleaner')).toBe('true')

    await navigate(cdp, origin)
    expect(await themeApplied(cdp, 'system-cleaner', 14)).toBe(true)
    expect(await cdp.evaluate(`getComputedStyle(document.body).backgroundImage.includes('gradient')`)).toBe(true)

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 840, deviceScaleFactor: 1, mobile: true })
    try {
      expect(await themeApplied(cdp, 'system-cleaner', 0)).toBe(true)
      expect(await cdp.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true)
      await click(cdp, 'button[aria-label="Open dashboard navigation"]')
      await waitFor(() => cdp.evaluate(`Array.from(document.querySelectorAll('[data-dashboard-mobile-sidebar] [data-dashboard-section-entry]')).some(link => link.getClientRects().length > 0)`), 5_000)
    }
    finally {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
    }
    await openAppearance(cdp, origin)

    const imported = {
      ...starter,
      id: 'midnight-sample',
      name: 'Midnight Sample',
      layout: 'flush',
      overview: 'panel',
      light: { ...starter.light, canvas: '#e0dff0' },
      dark: { ...starter.dark, canvas: '#13152b', surface: '#292841', text: '#f2efff' },
    }
    const manifest = join(e2e!.database.directory, 'dashboard-theme.json')

    await Bun.write(manifest, JSON.stringify({ ...imported, light: { ...imported.light, canvas: 'url(/unknown)' } }))
    await chooseThemeFile(cdp, manifest)
    await waitFor(() => cdp.evaluate(`document.querySelector('[role="alert"]')?.textContent.includes('light.canvas') === true`), 5_000)
    expect(await themeApplied(cdp, 'system-cleaner', 0)).toBe(true)

    await Bun.write(manifest, JSON.stringify(imported))
    await chooseThemeFile(cdp, manifest)
    await waitFor(() => themeApplied(cdp, imported.id, 0), 5_000)
    expect(await pressed(cdp, imported.name)).toBe('true')

    await Bun.write(manifest, JSON.stringify({ ...imported, layout: 'inset', radius: 18 }))
    await chooseThemeFile(cdp, manifest)
    await waitFor(() => themeApplied(cdp, imported.id, 0), 5_000)
    expect(await cdp.evaluate(`document.querySelectorAll('[data-theme-group="installed"] button[data-theme-id="${imported.id}"]').length`)).toBe(2)

    await click(cdp, { selector: '[aria-label="Color mode"] button', text: 'Dark' })
    await navigate(cdp, origin)
    expect(await themeApplied(cdp, imported.id, 18)).toBe(true)
    expect(await cdp.evaluate(`getComputedStyle(document.querySelector('[data-dashboard-content]')).backgroundColor`)).toBe('rgb(19, 21, 43)')
    expect(await cdp.evaluate(`getComputedStyle(document.querySelector('[data-dashboard-hero]')).backgroundImage.includes('gradient')`)).toBe(true)

    await navigate(cdp, `${origin}/jobs/history`)
    const filter = 'select[data-dashboard-field]'
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${filter}'))`), 10_000)
    expect(await cdp.evaluate(`(() => {
      const style = getComputedStyle(document.querySelector('${filter}'))
      return [style.backgroundColor, style.color]
    })()`)).toEqual(['rgb(41, 40, 65)', 'rgb(242, 239, 255)'])

    await openAppearance(cdp, origin)
    await click(cdp, { selector: 'button', text: 'Delete theme' })
    await confirmDialog(cdp, 'Delete theme')
    await waitFor(() => themeApplied(cdp, startingTheme, 0), 5_000)
    expect(await cdp.evaluate(`document.querySelector('button[data-theme-id="${startingTheme}"]')?.getAttribute('aria-pressed')`)).toBe('true')
    expect(await cdp.evaluate(`document.querySelector('button[data-theme-id="${imported.id}"]')`)).toBeNull()
    await click(cdp, { selector: 'button', text: 'Reset to defaults' })
    await confirmDialog(cdp, 'Reset to defaults')
  }, 120_000)

  test('previews theme drafts, restores on cancel, and saves an editable account theme', async () => {
    const { cdp } = e2e!.browser
    const origin = e2e!.origin
    await openAppearance(cdp, origin)
    await click(cdp, { selector: '[aria-label="Color mode"] button', text: 'Light' })
    const manager = '[data-dashboard-theme-manager]'
    const editor = 'form.dashboard-theme-editor'
    const command = (label: string, scope = manager) => click(cdp, { selector: `${scope} button`, text: label })
    const activeTheme = () => cdp.evaluate<string>('document.documentElement.dataset.dashboardTheme')
    const fill = async (name: string, value: string) => {
      const selector = `${editor} [name="${name}"]`
      await cdp.evaluate(`(() => { const field = document.querySelector(${JSON.stringify(selector)}); field.focus(); field.select() })()`)
      await cdp.send('Input.insertText', { text: value })
    }
    const savedTheme = await activeTheme()
    await command('New theme')
    await waitFor(() => cdp.evaluate(`document.activeElement?.getAttribute('name') === 'name'`), 5_000)
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
    expect(await cdp.evaluate(`document.activeElement?.getAttribute('name')`)).toBe('description')
    for (const [field, color] of [['canvas', '#ead5c4'], ['surface', '#f4e4d8'], ['accent', '#752c19']]) {
      await fill(`light.${field}`, color!)
      expect(await cdp.evaluate(`document.documentElement.style.getPropertyValue('--dashboard-${field}')`)).toContain(color!)
    }
    await command('Cancel', editor)
    await waitFor(async () => await activeTheme() === savedTheme, 5_000)
    expect(await cdp.evaluate(`Boolean(document.querySelector('${editor}'))`)).toBe(false)

    await command('New theme')
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${editor}'))`), 5_000)
    await fill('name', 'Terracotta test theme')
    await fill('light.canvas', '#ead5c4')
    const created = await activeTheme()
    await command('Save theme', editor)
    await waitFor(() => cdp.evaluate(`document.querySelector('${manager} [role="status"]')?.textContent?.includes('was saved')`), 5_000)
    await openAppearance(cdp, origin)
    expect(await activeTheme()).toBe(created)
    expect(await cdp.evaluate("document.documentElement.style.getPropertyValue('--dashboard-canvas')")).toContain('#ead5c4')

    await command('Edit')
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${editor}'))`), 5_000)
    await fill('name', 'Renamed test theme')
    await command('Save theme', editor)
    await waitFor(() => cdp.evaluate(`document.querySelector('${manager} [role="status"]')?.textContent?.includes('Renamed test theme was saved')`), 5_000)
    expect(await activeTheme()).toBe(created)
    await command('Delete theme')
    await confirmDialog(cdp, 'Delete theme')
    await waitFor(async () => await activeTheme() === startingTheme, 5_000)
  }, 120_000)

  test('the Settings panes use the same native-style layout in both themes', async () => {
    const { cdp } = e2e!.browser
    const { origin } = e2e!
    await openAppearance(cdp, origin)
    await click(cdp, { selector: '[aria-label="Color mode"] button', text: 'Light' })
    const original = await settingsStyle(cdp)
    await selectThemePair(cdp, 'system-cleaner')
    await waitFor(() => themeApplied(cdp, 'system-cleaner', 0), 5_000)
    expect(await settingsStyle(cdp)).toEqual(original)

    await click(cdp, { selector: '[aria-label="Color mode"] button', text: 'Dark' })
    const cleanerDark = await settingsStyle(cdp)
    expect(cleanerDark).not.toEqual(original)
    await selectThemePair(cdp, 'original')
    await waitFor(() => themeApplied(cdp, 'original', 0), 5_000)
    expect(await settingsStyle(cdp)).toEqual(cleanerDark)

    for (const pane of ['mail', 'billing']) {
      const link = `[aria-label="Settings"] a[href="/settings/${pane}"]`
      await click(cdp, link)
      await waitFor(() => cdp.evaluate(`document.querySelector('${link}')?.getAttribute('aria-current') === 'page' && !!document.querySelector('[data-settings-section]')`), 10_000)
    }

    await openAppearance(cdp, origin)
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 840, deviceScaleFactor: 1, mobile: true })
    try {
      const menu = 'button[aria-controls="settings-navigation"]'
      expect(await cdp.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true)
      expect(await cdp.evaluate(`document.querySelector('${menu}')?.getAttribute('aria-expanded')`)).toBe('false')
      await click(cdp, menu)
      await waitFor(() => cdp.evaluate(`document.querySelector('${menu}')?.getAttribute('aria-expanded') === 'true'`), 5_000)
      expect(await cdp.evaluate(`document.querySelector('[aria-label="Settings"] [aria-current="page"]')?.getClientRects().length`)).toBe(1)
    }
    finally {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
    }
    await click(cdp, { selector: 'button', text: 'Reset to defaults' })
    await confirmDialog(cdp, 'Reset to defaults')
  }, 120_000)

  test('opens and reuses a separate Settings window and applies preferences in the dashboard', async () => {
    const { browser, origin } = e2e!
    const { cdp } = browser
    await navigate(cdp, origin)
    expect(await cdp.evaluate(`(async () => {
      const response = await fetch('/settings')
      const page = new DOMParser().parseFromString(await response.text(), 'text/html')
      return ['Back', 'Forward'].map(label => page.querySelector('button[aria-label="' + label + '"]')?.disabled)
    })()`)).toEqual([true, true])
    const dashboardTarget = browser.target.split('/').pop()
    const settingsTargets = async () => {
      const targets = await (await fetch(`http://127.0.0.1:${browser.port}/json/list`)).json() as DashboardTarget[]
      return targets.filter(target => target.id !== dashboardTarget && target.url.startsWith(`${origin}/settings`))
    }

    await click(cdp, '[data-dashboard-sidebar-tree] a[href="/settings"]')
    const target = await waitFor(async () => (await settingsTargets())[0] ?? null, 15_000, { label: 'the separate Settings window' })
    const settings = await connect(target.webSocketDebuggerUrl)
    try {
      expect(await cdp.evaluate('location.pathname')).toBe('/')
      await waitFor(() => settings.evaluate(`Boolean(document.querySelector('[data-dashboard-settings] [data-dashboard-settings-content]'))`), 10_000)
      expect(await settings.evaluate(`document.querySelector('[data-dashboard-web-sidebar]') === null`)).toBe(true)
      expect(await settings.evaluate(`document.querySelector('[aria-label="Back"]').disabled`)).toBe(true)
      expect(await settings.evaluate(`document.querySelector('[aria-label="Forward"]').disabled`)).toBe(true)

      await click(settings, 'input[aria-label="Search settings"]')
      await settings.send('Input.insertText', { text: 'theme' })
      await waitFor(() => settings.evaluate(`(document.querySelector('[aria-label="Settings"] a[href="/settings/mail"]')?.getClientRects().length ?? 0) === 0`), 5_000)
      await click(settings, '[aria-label="Settings"] a[href="/settings/appearance"]')
      await waitFor(() => settings.evaluate(`location.pathname === '/settings/appearance' && !document.querySelector('[aria-label="Back"]').disabled && Boolean(document.querySelector('button[data-theme-id="system-cleaner"]'))`), 10_000)
      await click(settings, 'button[aria-label="Back"]')
      await waitFor(() => settings.evaluate(`location.pathname === '/settings' && !document.querySelector('[aria-label="Forward"]').disabled && Boolean(document.querySelector('[data-dashboard-settings-content] .dashboard-config-intro'))`), 10_000)
      await click(settings, 'button[aria-label="Forward"]')
      await waitFor(() => settings.evaluate(`location.pathname === '/settings/appearance' && Boolean(document.querySelector('button[data-theme-id="system-cleaner"]'))`), 10_000)

      await click(settings, { selector: '[aria-label="Color mode"] button', text: 'Dark' })
      await selectThemePair(settings, 'system-cleaner')
      await waitFor(() => cdp.evaluate(`document.documentElement.dataset.dashboardTheme === 'system-cleaner' && document.documentElement.dataset.colorMode === 'dark'`), 10_000)
      await click(cdp, '[data-dashboard-section-sidebar] [href="/settings"]')
      expect((await settingsTargets()).map(window => window.id)).toEqual([target.id])
      expect(await settings.evaluate('location.pathname')).toBe('/settings/appearance')
      expect(await cdp.evaluate('location.pathname')).toBe('/')

      await click(settings, { selector: 'button', text: 'Reset to defaults' })
      await confirmDialog(settings, 'Reset to defaults')
      await waitFor(() => cdp.evaluate(`document.documentElement.dataset.dashboardTheme === '${startingTheme}'`), 5_000)
    }
    finally {
      await settings.evaluate('window.close()').catch(() => {})
      settings.disconnect()
    }
  }, 120_000)

  test('Software Update installs selected projects and offers Restart Now once finished', async () => {
    const { cdp } = e2e!.browser
    const origin = e2e!.origin
    const projects = [
      { id: 'shop', name: 'Shop', current: true, installed: '1.0.0', latest: '1.1.0', available: true, supported: true },
      { id: 'site', name: 'Site', current: false, installed: '1.0.0', latest: '1.1.0', available: true, supported: true },
    ]
    let selected: string[] = []
    let started = false
    let restarting = false
    let restartedUpdate: string | undefined
    const report = (running: boolean, restartStatus?: 'complete') => ({
      id: 'fixture',
      running,
      restartAvailable: !running && !restartStatus,
      projects: projects.map(project => ({ id: project.id, name: project.name, version: '1.1.0', status: running ? 'updating' : 'complete', restartStatus })),
      logFile: '/tmp/buddy-upgrade.log',
    })
    const stop = await cdp.intercept([{ urlPattern: `${origin}/__buddy/software-update*` }], async ({ requestId, request }, session) => {
      const install = request.method === 'POST' && request.url.endsWith('/install')
      const restart = request.method === 'POST' && request.url.endsWith('/restart')
      if (install) {
        started = true
        selected = JSON.parse(request.postData ?? '{}').projects
      }
      if (restart) {
        restarting = true
        restartedUpdate = JSON.parse(request.postData ?? '{}').updateId
        // Restarting the dashboard can drop the POST before its response arrives.
        await session.send('Fetch.failRequest', { requestId, errorReason: 'ConnectionReset' })
        return
      }
      const payload = install
        ? { update: report(true) }
        : { checked: true, projects, update: started ? report(false, restarting ? 'complete' : undefined) : null }
      await session.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: install ? 202 : 200,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
        body: Buffer.from(JSON.stringify(payload)).toString('base64'),
      })
    })

    try {
      await openAppearance(cdp, origin)
      const link = '[aria-label="Settings"] a[href="/settings/software-update"]'
      await click(cdp, link)
      await waitFor(() => cdp.evaluate(`location.pathname === '/settings/software-update' && document.querySelector('button[aria-label="Update Shop"]')?.getAttribute('aria-checked') === 'true'`), 10_000)
      expect(await cdp.evaluate(`document.querySelector('[data-setting="available-framework"]').textContent.includes('1.1.0')`)).toBe(true)
      expect(await cdp.evaluate(`document.querySelector('button[aria-label="Update Site"]')?.getAttribute('aria-checked')`)).toBe('false')

      await click(cdp, 'button[aria-label="Update Site"]')
      // Both actions ask first, and nothing is sent until the dialog is confirmed.
      await click(cdp, { selector: '[data-setting="install-updates"] button', text: 'Update Now' })
      expect(started).toBe(false)
      await confirmDialog(cdp, 'Update Now')
      const restartButton = '[data-setting="restart-updated-projects"] button'
      await waitFor(() => cdp.evaluate(`document.querySelector('${restartButton}')?.textContent.trim() === 'Restart Now'`), 10_000)
      expect(selected).toEqual(['shop', 'site'])

      await click(cdp, restartButton)
      expect(restarting).toBe(false)
      await confirmDialog(cdp, 'Restart Now')
      await waitFor(() => cdp.evaluate(`document.querySelector('[data-dashboard-settings-content]').textContent.includes('The updated projects restarted.')`), 10_000)
      expect(restartedUpdate).toBe('fixture')
      expect(await cdp.evaluate(`Boolean(document.querySelector('${restartButton}'))`)).toBe(false)
    }
    finally {
      await stop()
    }
  }, 120_000)

  test('a hidden section leaves the sidebar, and comes back', async () => {
    const { cdp } = e2e!.browser
    const { origin } = e2e!
    await navigate(cdp, origin)
    await waitFor(async () => await sectionShown(cdp, 'app') || null, 5_000, { label: 'the App section in the sidebar' })

    const toggle = 'button[role="switch"][aria-label="Show App section"]'
    await openAppearance(cdp, origin)
    await click(cdp, toggle)
    await waitFor(() => cdp.evaluate(`document.querySelector('${toggle}')?.getAttribute('aria-checked') === 'false'`), 5_000)
    await navigate(cdp, `${origin}/models/team`)
    expect(await sectionShown(cdp, 'app')).toBe(false)

    await openAppearance(cdp, origin)
    await click(cdp, toggle)
    await waitFor(() => cdp.evaluate(`document.querySelector('${toggle}')?.getAttribute('aria-checked') === 'true'`), 5_000)
    await navigate(cdp, origin)
    await waitFor(async () => await sectionShown(cdp, 'app') || null, 5_000, { label: 'the App section back in the sidebar' })
  }, 120_000)

  test('app icon, desktop presence, and open at login render, update the tab icon, and persist across reload', async () => {
    const { cdp } = e2e!.browser
    const { origin } = e2e!
    await openAppearance(cdp, origin)

    // Regression test for #3647: DashboardAppIconSettings must render all three
    // icon choices with loaded PNG images, not an empty :for placeholder.
    const initial = await cdp.evaluate<{ labels: string[], loaded: boolean[], checked: string | null }>(`(() => {
      const row = document.querySelector('[data-setting="dashboard-app-icon"]')
      const labels = [...row.querySelectorAll('label')].map(el => el.textContent.trim())
      const loaded = [...row.querySelectorAll('img')].map(img => img.complete && img.naturalWidth > 0)
      const checked = row.querySelector('input[type="radio"]:checked')?.value ?? null
      return { labels, loaded, checked }
    })()`)
    expect(initial.labels).toEqual(['Your app’s icon', 'Glacier', 'Midnight'])
    expect(initial.loaded).toEqual([true, true, true])
    expect(initial.checked).toBe('app')

    await click(cdp, { selector: '[data-setting="dashboard-app-icon"] label', text: 'Midnight' })
    await waitFor(async () => {
      const href = await cdp.evaluate<string>(`document.querySelector('link[data-dashboard-app-icon]')?.getAttribute('href') ?? ''`)
      return href.includes('icon=midnight') ? href : null
    }, 5_000, { label: 'midnight favicon applied' })

    await click(cdp, { selector: '[data-setting="dashboard-desktop-presence"] button', text: 'Menu bar' })
    await click(cdp, '[data-setting="dashboard-open-at-login"] button[role="switch"]')
    await waitFor(async () => (await cdp.evaluate<boolean>(`document.querySelector('[data-setting="dashboard-open-at-login"] button[role="switch"]')?.getAttribute('aria-checked') === 'true'`)) || null, 5_000, { label: 'open at login switched on' })

    await openAppearance(cdp, origin)
    const persisted = await cdp.evaluate<{ icon: string | null, favicon: string, presence: string | null, openAtLogin: string | null }>(`(() => ({
      icon: document.querySelector('[data-setting="dashboard-app-icon"] input[type="radio"]:checked')?.value ?? null,
      favicon: document.querySelector('link[data-dashboard-app-icon]')?.getAttribute('href') ?? '',
      presence: document.querySelector('[data-setting="dashboard-desktop-presence"] [aria-pressed="true"], [data-setting="dashboard-desktop-presence"] [aria-checked="true"]')?.textContent.trim() ?? null,
      openAtLogin: document.querySelector('[data-setting="dashboard-open-at-login"] button[role="switch"]')?.getAttribute('aria-checked') ?? null,
    }))()`)
    expect(persisted.icon).toBe('midnight')
    expect(persisted.favicon).toContain('icon=midnight')
    expect(persisted.presence).toBe('Menu bar')
    expect(persisted.openAtLogin).toBe('true')

    await click(cdp, { selector: 'button', text: 'Reset to defaults' })
    await confirmDialog(cdp, 'Reset to defaults')
    await waitFor(async () => (await cdp.evaluate<boolean>(`document.querySelector('[data-setting="dashboard-app-icon"] input[type="radio"]:checked')?.value === 'app'`)) || null, 5_000, { label: 'app icon reset to default' })
  }, 120_000)
})

/**
 * Confirms the open confirmation dialog with its `label` button. Resetting
 * the appearance and removing a theme both ask first since 561beafaf7.
 */
async function confirmDialog(cdp: Cdp, label: string): Promise<void> {
  await waitFor(async () => await cdp.evaluate<boolean>(`!!document.querySelector('[role="alertdialog"]')`) || null, 5_000, { label: `the "${label}" confirmation` })
  await click(cdp, { selector: '[role="alertdialog"] button', text: label })
}

async function openAppearance(cdp: Cdp, origin: string): Promise<void> {
  await navigate(cdp, `${origin}/settings/appearance`)
  await waitFor(async () => await cdp.evaluate<boolean>(`!!document.querySelector('[aria-label="Color mode"] button') && !!document.querySelector('button[role="switch"][aria-label^="Show "]')`) || null, 20_000, { label: 'the appearance settings' })
}

async function settingsStyle(cdp: Cdp): Promise<string[]> {
  return await cdp.evaluate(`['.dashboard-settings-sidebar', '.dashboard-settings-pane', '[data-settings-pane-header]', '.stx-settings-card'].map(selector => {
    const style = getComputedStyle(document.querySelector(selector))
    return [style.backgroundColor, style.color, style.borderRadius].join(' ')
  })`)
}

/** What `<html>` says about the page's look. */
async function root(cdp: Cdp): Promise<{ appearance: string, colorMode: string, dark: boolean }> {
  return await cdp.evaluate(`({ appearance: document.documentElement.dataset.appearance ?? '', colorMode: document.documentElement.dataset.colorMode ?? '', dark: document.documentElement.classList.contains('dark') })`)
}

/** `aria-pressed` on the settings button for `label`: a style card names it first, a color mode only. */
async function pressed(cdp: Cdp, label: string): Promise<string | null> {
  return await cdp.evaluate(`[...document.querySelectorAll('button[aria-pressed]')].find(button => button.textContent.trim().startsWith(${JSON.stringify(label)}))?.getAttribute('aria-pressed') ?? null`)
}

/** Whether the sidebar section with this id is on screen. */
async function sectionShown(cdp: Cdp, id: string): Promise<boolean> {
  return await cdp.evaluate(`(() => {
    const node = document.querySelector('[data-sidebar-section][data-section-id=' + JSON.stringify(${JSON.stringify(id)}) + ']')
    return !!node && node.getClientRects().length > 0
  })()`)
}

async function selectThemePair(cdp: Cdp, id: string): Promise<void> {
  for (const side of ['light', 'dark'])
    await click(cdp, `[data-theme-side="${side}"] [data-theme-id="${id}"]`)
}

async function chooseThemeFile(cdp: Cdp, path: string): Promise<void> {
  const { root } = await cdp.send('DOM.getDocument') as { root: { nodeId: number } }
  const { nodeId } = await cdp.send('DOM.querySelector', {
    nodeId: root.nodeId,
    selector: 'input[type="file"][accept=".json,application/json"]',
  }) as { nodeId: number }
  expect(nodeId).toBeGreaterThan(0)
  await cdp.send('DOM.setFileInputFiles', { nodeId, files: [path] })
}

async function themeApplied(cdp: Cdp, id: string, radius: number): Promise<boolean> {
  return await cdp.evaluate(`document.documentElement.dataset.dashboardTheme === ${JSON.stringify(id)}
    && getComputedStyle(document.querySelector('[data-dashboard-content]')).borderTopLeftRadius === '${radius}px'`)
}
