import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createDashboardShortcutHandler,
  DASHBOARD_SHORTCUT_GROUPS,
  isShortcutEditableTarget,
} from '../../storage/framework/defaults/functions/dashboard-shortcuts'
import { buildNavSections } from '../../storage/framework/defaults/resources/functions/dashboard/sidebar'
import { settingsPaneLabel } from '../../storage/framework/defaults/resources/functions/dashboard/settings-panes'
import { resolveSettingsPaneLabels } from '../../storage/framework/defaults/resources/functions/dashboard/settings-panes-server'

const ROOT = join(import.meta.dir, '../..')

function readDefault(relPath: string): string {
  return readFileSync(join(ROOT, 'storage/framework/defaults', relPath), 'utf8')
}

function makeKeyEvent(overrides: Partial<KeyboardEvent> & { key: string }): KeyboardEvent {
  let prevented = false
  return {
    key: overrides.key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    defaultPrevented: false,
    target: null,
    preventDefault() {
      prevented = true
    },
    get _prevented() {
      return prevented
    },
    ...overrides,
  } as unknown as KeyboardEvent & { _prevented: boolean }
}

describe('Phase 6a: Dashboard keyboard shortcuts', () => {
  it('handles /, ?, Cmd+,, Esc reorder exit, and g-chords while ignoring editable targets', () => {
    let clock = 1000
    const calls: string[] = []
    let reordering = true
    let helpOpen = false

    const handler = createDashboardShortcutHandler({
      openSearch: () => calls.push('search'),
      openHelp: () => {
        helpOpen = true
        calls.push('help')
      },
      openSettings: () => {
        calls.push('settings')
        return true
      },
      isReordering: () => reordering,
      exitReorderMode: () => {
        reordering = false
        calls.push('exit-reorder')
      },
      isHelpOpen: () => helpOpen,
      closeHelp: () => {
        helpOpen = false
        calls.push('close-help')
      },
      navigate: href => calls.push(`nav:${href}`),
      now: () => clock,
    })

    // Editable target blocks shortcuts
    handler.handleKeydown(makeKeyEvent({ key: '/', target: { tagName: 'INPUT' } as unknown as EventTarget }))
    handler.handleKeydown(makeKeyEvent({ key: '?', target: { tagName: 'TEXTAREA' } as unknown as EventTarget }))
    expect(calls).toEqual([])
    expect(isShortcutEditableTarget({ isContentEditable: true } as unknown as EventTarget)).toBe(true)

    // '/' opens search
    handler.handleKeydown(makeKeyEvent({ key: '/' }))
    // '?' opens help, Esc closes help first, next Esc exits reorder mode
    handler.handleKeydown(makeKeyEvent({ key: '?', shiftKey: true }))
    handler.handleKeydown(makeKeyEvent({ key: 'Escape' }))
    handler.handleKeydown(makeKeyEvent({ key: 'Escape' }))
    expect(calls).toEqual(['search', 'help', 'close-help', 'exit-reorder'])

    // g + h, g + d, g + l, g + s chords
    handler.handleKeydown(makeKeyEvent({ key: 'g' }))
    clock += 200
    handler.handleKeydown(makeKeyEvent({ key: 'h' }))

    handler.handleKeydown(makeKeyEvent({ key: 'g' }))
    clock += 200
    handler.handleKeydown(makeKeyEvent({ key: 'd' }))

    handler.handleKeydown(makeKeyEvent({ key: 'g' }))
    clock += 200
    handler.handleKeydown(makeKeyEvent({ key: 'l' }))

    handler.handleKeydown(makeKeyEvent({ key: 'g' }))
    clock += 200
    handler.handleKeydown(makeKeyEvent({ key: 's' }))

    // Expired chord does not navigate
    handler.handleKeydown(makeKeyEvent({ key: 'g' }))
    clock += 1500
    handler.handleKeydown(makeKeyEvent({ key: 'h' }))

    // Synthetic or browser autofill keyboard events without a string key must not throw
    expect(() => handler.handleKeydown(makeKeyEvent({ key: undefined as unknown as string }))).not.toThrow()
    expect(() => handler.handleKeydown(makeKeyEvent({ key: undefined as unknown as string, altKey: true, shiftKey: true }))).not.toThrow()

    expect(calls).toEqual([
      'search',
      'help',
      'close-help',
      'exit-reorder',
      'nav:/',
      'nav:/deployments',
      'nav:/logs',
      'settings',
    ])
    expect(DASHBOARD_SHORTCUT_GROUPS.length).toBeGreaterThanOrEqual(2)
  })
})

describe('Phase 6a: Themes, Print CSS, Routing, and i18n', () => {
  it('dashboard-theme.css styles top bar, focus-visible, narrow settings fields, reduced motion, and print', () => {
    const css = readDefault('styles/dashboard-theme.css')
    expect(css).toContain('html[data-dashboard-layout] [data-dashboard-top-bar]')
    expect(css).toContain('html[data-dashboard-layout] :is(a, button, input, select, textarea')
    expect(css).toContain('.dashboard-config-field')
    expect(css).toContain('@media (prefers-reduced-motion: reduce)')
    expect(css).toContain('@media print')
    expect(css).toContain('[data-dashboard-web-sidebar]')
  })

  it('default.stx uses 100dvh in Arc layout and mounts Keyboard Shortcuts modal', () => {
    const layout = readDefault('views/dashboard/layouts/default.stx')
    expect(layout).toContain('calc(100dvh - (2 * var(--dash-arc-gap)))')
    expect(layout).toContain('createDashboardShortcutHandler')
    expect(layout).toContain('title="Keyboard Shortcuts"')
  })

  it('sections/[section].stx sets 404 on unknown sections and DashboardSectionSidebar reads detail.url', () => {
    const sectionPage = readDefault('views/dashboard/sections/[section].stx')
    expect(sectionPage).toContain('setResponseStatus(404)')

    const sectionSidebar = readDefault('resources/components/Dashboard/DashboardSectionSidebar.stx')
    expect(sectionSidebar).toContain('detail?.url')
  })

  it('sidebar includes /dependencies in Library and settings-panes translates with fallback', async () => {
    const library = buildNavSections().find(([id]) => id === 'library')?.[2] ?? []
    expect(library.some(item => item.to === '/dependencies' && item.text === 'Dependencies')).toBe(true)
    expect(settingsPaneLabel('/settings/environment')).toBe('Environment Variables')
    expect(settingsPaneLabel('/settings/appearance')).toBe('Appearance')
    const serverLabels = resolveSettingsPaneLabels()
    expect(settingsPaneLabel('/settings/environment', serverLabels)).toBe('Environment Variables')
    expect(settingsPaneLabel('/settings/appearance', { '/settings/appearance': 'Darstellung' })).toBe('Darstellung')

    const browserBuild = await Bun.build({
      entrypoints: [
        join(ROOT, 'storage/framework/defaults/resources/functions/dashboard/settings-panes.ts'),
        join(ROOT, 'storage/framework/defaults/views/dashboard/composables/settings-window.ts'),
        join(ROOT, 'storage/framework/defaults/views/dashboard/composables/useSettingsWindow.ts'),
      ],
      external: ['@stacksjs/stx'],
      target: 'browser',
      write: false,
    })
    expect(browserBuild.success).toBe(true)
  })
})
