import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { clearDashboardClientCaches } from '../../storage/framework/defaults/functions/auth'
import {
  createDashboardShortcutHandler,
  filterDashboardShortcutGroups,
} from '../../storage/framework/defaults/functions/dashboard-shortcuts'

const ROOT = join(import.meta.dir, '../..')

function readFile(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8')
}

function makeKeyEvent(overrides: Partial<KeyboardEvent> & { key: string }): KeyboardEvent {
  let prevented = false
  return {
    key: overrides.key,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    isComposing: false,
    target: null,
    get defaultPrevented() { return prevented },
    preventDefault() { prevented = true },
    ...overrides,
  } as unknown as KeyboardEvent
}

describe('Phase 3c: Craft shortcuts, shell FOUC/focus, shared auth, SoftwareUpdate, and ProjectSwitcher', () => {
  it('routes g s to openSettings even inside Craft while suppressing duplicate Cmd+,', () => {
    let settingsOpened = 0
    const navigated: string[] = []
    let nowMs = 1_000

    const handler = createDashboardShortcutHandler({
      openSearch: () => {},
      openHelp: () => {},
      openSettings: () => { settingsOpened++; return true },
      isSettingsShortcutHandledByNative: () => true,
      availablePaths: ['/', '/settings'],
      isReordering: () => false,
      exitReorderMode: () => {},
      isHelpOpen: () => false,
      closeHelp: () => {},
      navigate: href => navigated.push(href),
      now: () => nowMs,
    })

    // Cmd+, is owned by Craft native menu -> web handler does not double-open
    handler.handleKeydown(makeKeyEvent({ key: ',', metaKey: true }))
    expect(settingsOpened).toBe(0)

    // g s ALWAYS opens the native Settings window instead of falling through to navigate('/settings')
    handler.handleKeydown(makeKeyEvent({ key: 'g' }))
    nowMs += 100
    handler.handleKeydown(makeKeyEvent({ key: 's' }))
    expect(settingsOpened).toBe(1)
    expect(navigated).toEqual([])

    // g d is suppressed because /deployments is not in availablePaths
    nowMs += 100
    handler.handleKeydown(makeKeyEvent({ key: 'g' }))
    nowMs += 100
    handler.handleKeydown(makeKeyEvent({ key: 'd' }))
    expect(navigated).toEqual([])

    const filtered = filterDashboardShortcutGroups(['/', '/settings'])
    const goItems = filtered.find(group => group.title.startsWith('Go to'))?.items ?? []
    expect(goItems.map(i => i.href)).toEqual(['/', '/settings'])
  })

  it('keeps dashboard-icons.css inside @head, the appearance bootstrap right after it, and fixes sticky header & focus', () => {
    const defaultLayout = readFile('storage/framework/defaults/views/dashboard/layouts/default.stx')
    const headEnd = defaultLayout.indexOf('@endhead')
    expect(defaultLayout.indexOf('dashboard-icons.css')).toBeLessThan(headEnd)
    // stx lifts the @head block out before it expands directives, so a directive
    // inside it reaches the browser as literal text and nothing stamps <html>
    // (tests/e2e/dashboard/appearance-settings.test.ts sees that in a browser).
    // After @endhead it expands to a synchronous script ahead of the first element.
    expect(defaultLayout.indexOf('@appearanceBootstrap')).toBeGreaterThan(headEnd)
    expect(defaultLayout.indexOf('@appearanceBootstrap')).toBeLessThan(defaultLayout.indexOf('<style>'))
    expect(defaultLayout).toContain('sticky top-14 lg:top-0 z-40')
    expect(defaultLayout).toContain('sidebarOrder.destroy()')
    expect(defaultLayout).toContain('[data-dashboard-section-entry]')

    const settingsLayout = readFile('storage/framework/defaults/views/dashboard/layouts/settings.stx')
    const settingsHeadEnd = settingsLayout.indexOf('@endhead')
    expect(settingsLayout.indexOf('@appearanceBootstrap')).toBeGreaterThan(settingsHeadEnd)
    expect(settingsLayout.indexOf('@appearanceBootstrap')).toBeLessThan(settingsLayout.indexOf('<script client>'))
    expect(settingsLayout).toContain('attachSettingsPaneListener()')
    expect(settingsLayout).toContain('settingsMain.current?.focus')

    const settingsWindow = readFile('storage/framework/defaults/views/dashboard/composables/settings-window.ts')
    // Plain "Settings" brings the open browser window forward on the pane it
    // is showing; only a link to a named pane moves it
    // (tests/e2e/dashboard/appearance-settings.test.ts reuses the window so).
    expect(settingsWindow).toContain("else if (url.pathname !== '/settings' || url.search) {")

    const useSettings = readFile('storage/framework/defaults/views/dashboard/composables/useSettingsWindow.ts')
    expect(useSettings).toContain('activePath.set(settingsPanePath(location.pathname))')
  })

  it('evicts all 3 sessionStorage keys via clearDashboardClientCaches and checks shared auth/API/themes/switchers', () => {
    const removed: string[] = []
    const prevStorage = globalThis.sessionStorage
    ;(globalThis as Record<string, unknown>).sessionStorage = {
      removeItem(key: string) { removed.push(key) },
    }
    try {
      clearDashboardClientCaches()
      expect(removed).toEqual(['stacks-dashboard-auth', 'stacks-dashboard-kanban', 'stacks-dashboard-ci', 'stacks_impersonation'])
    }
    finally {
      ;(globalThis as Record<string, unknown>).sessionStorage = prevStorage
    }

    const authSrc = readFile('storage/framework/defaults/functions/auth.ts')
    expect(authSrc).toContain("Symbol.for('stacks.dashboard.authState')")
    expect(authSrc).toContain('signal: authSignal()')

    const apiSrc = readFile('storage/framework/defaults/functions/dashboard-api.ts')
    expect(apiSrc).toContain('clearDashboardClientCaches()')
    expect(apiSrc).toContain('refreshCsrfCookie(')

    const themesSrc = readFile('storage/framework/defaults/views/dashboard/composables/useDashboardThemes.ts')
    const persistence = themesSrc.indexOf('localStorage.setItem')
    const update = themesSrc.indexOf('preferences.set(next)')
    expect(persistence).toBeGreaterThan(-1)
    expect(update).toBeGreaterThan(persistence)

    const swSrc = readFile('storage/framework/defaults/resources/components/Dashboard/Settings/SoftwareUpdateDashboard.stx')
    expect(swSrc).toContain(':error="updateDialogError()"')
    expect(swSrc).toContain(':error="restartDialogError()"')
    expect(swSrc).toContain("if (pageFailure().startsWith('Lost connection to Buddy'))")

    const switcherSrc = readFile('storage/framework/defaults/resources/components/Dashboard/ProjectSwitcher.stx')
    expect(switcherSrc).toContain('let destroyed = false')
    expect(switcherSrc).toContain('if (destroyed || req !== loadSeq)')

    const projectsSrc = readFile('storage/framework/defaults/functions/projects.ts')
    expect(projectsSrc).toContain("addEventListener('visibilitychange'")
  })
})
