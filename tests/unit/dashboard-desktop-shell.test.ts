import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  applyDesktopAppIcon,
  applyDesktopOpenAtLogin,
  applyDesktopPresence,
  type CraftDesktopBridge,
} from '../../storage/framework/defaults/views/dashboard/composables/dashboard-desktop-shell'
import {
  DASHBOARD_DESKTOP_PRESENCES,
  DEFAULT_DASHBOARD_DESKTOP_PRESENCE,
  isDashboardDesktopPresence,
  parseDashboardPreferences,
} from '../../storage/framework/defaults/views/dashboard/composables/dashboard-preferences'

describe('dashboard desktop shell preferences (#3647)', () => {
  it('validates desktopPresence and openAtLogin in appearance preferences', () => {
    expect(DASHBOARD_DESKTOP_PRESENCES).toEqual(['dock', 'menubar', 'both'])
    expect(DEFAULT_DASHBOARD_DESKTOP_PRESENCE).toBe('dock')
    expect(isDashboardDesktopPresence('dock')).toBe(true)
    expect(isDashboardDesktopPresence('menubar')).toBe(true)
    expect(isDashboardDesktopPresence('both')).toBe(true)
    expect(isDashboardDesktopPresence('taskbar')).toBe(false)

    const parsed = parseDashboardPreferences({
      appearance: {
        sidebarStyle: 'macos',
        colorMode: 'system',
        hiddenSections: [],
        appIcon: 'glacier',
        desktopPresence: 'menubar',
        openAtLogin: true,
      },
    })
    expect(parsed.appearance?.desktopPresence).toBe('menubar')
    expect(parsed.appearance?.openAtLogin).toBe(true)

    expect(() => parseDashboardPreferences({
      appearance: { sidebarStyle: 'macos', colorMode: 'system', hiddenSections: [], desktopPresence: 'floating' },
    })).toThrow()
    expect(() => parseDashboardPreferences({
      appearance: { sidebarStyle: 'macos', colorMode: 'system', hiddenSections: [], openAtLogin: 'yes' },
    })).toThrow()
  })

  it('applies Dock visibility, open-at-login, and icon updates to the Craft bridge when present', async () => {
    const calls: string[] = []
    const craft: CraftDesktopBridge = {
      app: {
        hideDockIcon: async () => { calls.push('app.hideDockIcon') },
        showDockIcon: async () => { calls.push('app.showDockIcon') },
        setDockIcon: async (icon: string) => { calls.push(`app.setDockIcon:${icon}`) },
      },
      tray: {
        setIcon: async (icon: string) => { calls.push(`tray.setIcon:${icon}`) },
      },
      autoLaunch: {
        enable: async () => { calls.push('autoLaunch.enable'); return true },
        disable: async () => { calls.push('autoLaunch.disable'); return false },
      },
    }

    await applyDesktopPresence('menubar', craft)
    await applyDesktopPresence('both', craft)
    await applyDesktopPresence('dock', craft)
    expect(await applyDesktopOpenAtLogin(true, craft)).toBe(true)
    expect(await applyDesktopOpenAtLogin(false, craft)).toBe(false)
    await applyDesktopAppIcon('/__deps/dashboard-app-icon.png?icon=midnight', craft)

    expect(calls).toEqual([
      'app.hideDockIcon',
      'app.showDockIcon',
      'app.showDockIcon',
      'autoLaunch.enable',
      'autoLaunch.disable',
      'app.setDockIcon:/__deps/dashboard-app-icon.png?icon=midnight',
      'tray.setIcon:/__deps/dashboard-app-icon.png?icon=midnight',
    ])
  })

  it('handles absent or failing Craft bridge gracefully in browsers and unsupported OSes', async () => {
    await expect(applyDesktopPresence('menubar', undefined)).resolves.toBeUndefined()
    expect(await applyDesktopOpenAtLogin(true, undefined)).toBeNull()
    await expect(applyDesktopAppIcon('/__deps/dashboard-app-icon.png', undefined)).resolves.toBeUndefined()

    const unsupported: CraftDesktopBridge = {
      supports: () => false,
      app: {
        hideDockIcon: async () => { throw new Error('PLATFORM_NOT_SUPPORTED') },
      },
      autoLaunch: {
        enable: async () => { throw new Error('PLATFORM_NOT_SUPPORTED') },
      },
    }
    await expect(applyDesktopPresence('menubar', unsupported)).resolves.toBeUndefined()
    expect(await applyDesktopOpenAtLogin(true, unsupported)).toBeNull()
  })

  it('exposes icon, Dock/menu-bar presence, and open-at-login controls in Appearance settings', () => {
    const src = readFileSync(resolve('storage/framework/defaults/resources/components/Dashboard/Settings/DashboardAppIconSettings.stx'), 'utf8')
    expect(src).toContain('setting="dashboard-app-icon"')
    expect(src).toContain('setting="dashboard-desktop-presence"')
    expect(src).toContain('setting="dashboard-open-at-login"')
    expect(src).toContain('appearance.setDesktopPresence')
    expect(src).toContain('appearance.setOpenAtLogin')
  })
})
