import type { DashboardPreferences } from './dashboard-preferences'
import type { DashboardThemePreferences } from './dashboard-themes'
import { defineStore, derived, state } from '@stacksjs/stx'
import {
  applyDashboardTheme,
  DASHBOARD_THEME_STORAGE_KEY,
  installDashboardTheme,
  ORIGINAL_DASHBOARD_THEME,
  parseDashboardTheme,
  readDashboardThemes,
  resolveDashboardTheme,
} from './dashboard-themes'

import { dashboardPreferences, DASHBOARD_PREFERENCES_CHANGED } from './useDashboardPreferences'

function read(): DashboardThemePreferences {
  try {
    if (typeof window !== 'undefined')
      return readDashboardThemes(window.localStorage)
  }
  catch {
    // Storage access can be disabled by the browser.
  }
  return { active: ORIGINAL_DASHBOARD_THEME, installed: [] }
}

const dashboardThemeStore = defineStore('dashboard-themes', () => {
  const preferences = state(read())
  const active = derived(() => preferences().active)
  const installed = derived(() => preferences().installed)
  const sectionNavigation = derived(() => resolveDashboardTheme(active(), installed())?.navigation === 'sections')

  function apply(next: DashboardThemePreferences): void {
    preferences.set(next)
    if (typeof document !== 'undefined')
      applyDashboardTheme(document.documentElement, resolveDashboardTheme(next.active, next.installed))
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const g = globalThis as typeof globalThis & { __stacksDashboardThemeStorageListener?: (event: StorageEvent) => void }
    const listener = (event: StorageEvent) => {
      if (event.key === DASHBOARD_THEME_STORAGE_KEY || event.key === null)
        apply(read())
    }
    if (g.__stacksDashboardThemeStorageListener)
      window.removeEventListener('storage', g.__stacksDashboardThemeStorageListener)
    g.__stacksDashboardThemeStorageListener = listener
    window.addEventListener('storage', listener)
    window.addEventListener(DASHBOARD_PREFERENCES_CHANGED, (event) => {
      apply((event as CustomEvent<DashboardPreferences>).detail.themes ?? { active: ORIGINAL_DASHBOARD_THEME, installed: [] })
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
    apply(next)
    dashboardPreferences.save('themes', next)
  }

  function select(id: string): void {
    const current = preferences()
    if (id === ORIGINAL_DASHBOARD_THEME || resolveDashboardTheme(id, current.installed))
      save({ ...current, active: id })
  }

  function install(value: unknown): string {
    const theme = parseDashboardTheme(value)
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
      active: current.active === id ? ORIGINAL_DASHBOARD_THEME : current.active,
      installed: current.installed.filter(theme => theme.id !== id),
    })
  }

  return { active, installed, sectionNavigation, select, install, remove, sync: () => apply(read()) }
})

export function useDashboardThemes(): typeof dashboardThemeStore {
  return dashboardThemeStore
}
