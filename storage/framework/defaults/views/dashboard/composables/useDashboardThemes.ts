import type { DashboardPreferences } from './dashboard-preferences'
import type { DashboardThemePreferences, DashboardThemeSide } from './dashboard-themes'
import { defineStore, derived, effect, state } from '@stacksjs/stx'
import {
  applyDashboardTheme,
  DASHBOARD_THEME_STORAGE_KEY,
  DEFAULT_DASHBOARD_THEMES,
  installDashboardTheme,
  ORIGINAL_DASHBOARD_THEME,
  parseInstalledDashboardTheme,
  readDashboardThemes,
  resolveDashboardTheme,
} from './dashboard-themes'

import { useAppearance } from './useAppearance'
import { dashboardPreferences, DASHBOARD_PREFERENCES_CHANGED } from './useDashboardPreferences'

function read(): DashboardThemePreferences {
  try {
    if (typeof window !== 'undefined')
      return readDashboardThemes(window.localStorage)
  }
  catch {
    // Storage access can be disabled by the browser.
  }
  return DEFAULT_DASHBOARD_THEMES
}

const dashboardThemeStore = defineStore('dashboard-themes', () => {
  const appearance = useAppearance()
  const preferences = state(read())
  const side = derived(() => appearance.isDark() ? 'dark' : 'light')
  const active = derived(() => preferences()[side()])
  const installed = derived(() => preferences().installed)
  const tint = derived(() => preferences().tint)
  const sectionNavigation = derived(() => resolveDashboardTheme(active(), installed())?.navigation === 'sections')

  if (typeof document !== 'undefined') {
    effect(() => {
      const sidebar = appearance.themeSidebarOverride() ? appearance.sidebarStyle() : undefined
      applyDashboardTheme(document.documentElement, preferences(), side(), sidebar)
    })
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const g = globalThis as typeof globalThis & { __stacksDashboardThemeStorageListener?: (event: StorageEvent) => void }
    const listener = (event: StorageEvent) => {
      if (event.key === DASHBOARD_THEME_STORAGE_KEY || event.key === null)
        preferences.set(read())
    }
    if (g.__stacksDashboardThemeStorageListener)
      window.removeEventListener('storage', g.__stacksDashboardThemeStorageListener)
    g.__stacksDashboardThemeStorageListener = listener
    window.addEventListener('storage', listener)
    window.addEventListener(DASHBOARD_PREFERENCES_CHANGED, (event) => {
      preferences.set((event as CustomEvent<DashboardPreferences>).detail.themes ?? DEFAULT_DASHBOARD_THEMES)
    })
  }

  function save(next: DashboardThemePreferences): void {
    try {
      if (typeof window !== 'undefined')
        window.localStorage.setItem(DASHBOARD_THEME_STORAGE_KEY, JSON.stringify(next))
    }
    catch {
      // The authenticated dashboard can still sync without browser storage.
    }
    preferences.set(next)
    dashboardPreferences.save('themes', next)
  }

  function select(side: DashboardThemeSide, id: string): void {
    const current = preferences()
    if (id === ORIGINAL_DASHBOARD_THEME || resolveDashboardTheme(id, current.installed))
      save({ ...current, [side]: id })
  }

  function setTint(tint: boolean): void {
    save({ ...preferences(), tint })
  }

  function reset(): void {
    save({ ...DEFAULT_DASHBOARD_THEMES, installed: preferences().installed })
  }

  function install(value: unknown): string {
    const theme = parseInstalledDashboardTheme(value)
    save(installDashboardTheme(preferences(), theme))
    return theme.name
  }

  function remove(id: string): void {
    const current = preferences()
    if (!current.installed.some(theme => theme.id === id))
      return
    save({
      ...current,
      ...(current.light === id ? { light: ORIGINAL_DASHBOARD_THEME } : {}),
      ...(current.dark === id ? { dark: ORIGINAL_DASHBOARD_THEME } : {}),
      installed: current.installed.filter(theme => theme.id !== id),
    })
  }

  return { preferences, active, installed, tint, sectionNavigation, select, setTint, reset, install, remove, sync: () => preferences.set(read()) }
})

export function useDashboardThemes(): typeof dashboardThemeStore {
  return dashboardThemeStore
}
