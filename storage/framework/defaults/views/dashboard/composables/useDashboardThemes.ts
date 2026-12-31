import type { DashboardPreferences } from './dashboard-preferences'
import type { DashboardThemeDraft } from './dashboard-theme-editor'
import type { DashboardTheme, DashboardThemePreferences, DashboardThemeSide } from './dashboard-themes'
import { batch, defineStore, derived, effect, state } from '@stacksjs/stx'
import { createDashboardThemeDraft, previewDashboardTheme } from './dashboard-theme-editor'
import {
  applyDashboardTheme,
  DASHBOARD_THEME_STORAGE_KEY,
  DEFAULT_DASHBOARD_THEMES,
  installDashboardTheme,
  ORIGINAL_DASHBOARD_THEME,
  parseInstalledDashboardTheme,
  readDashboardThemes,
  removeDashboardTheme,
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
  const editor = state<DashboardThemeDraft | null>(null)
  const rendered = derived(() => {
    const draft = editor()
    const saved = preferences()
    if (!draft) return saved

    const preview = previewDashboardTheme(draft)
    return { ...saved, light: preview.id, dark: preview.id, installed: [preview] }
  })
  const side = derived(() => appearance.isDark() ? 'dark' : 'light')
  const active = derived(() => preferences()[side()])
  const installed = derived(() => preferences().installed)
  const tint = derived(() => preferences().tint)
  const sectionNavigation = derived(() => {
    const current = rendered()
    return resolveDashboardTheme(current[side()], current.installed)?.navigation === 'sections'
  })

  if (typeof document !== 'undefined') {
    effect(() => {
      const sidebar = appearance.themeSidebarOverride() ? appearance.sidebarStyle() : undefined
      applyDashboardTheme(document.documentElement, rendered(), side(), sidebar)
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
    window.addEventListener('stacks:auth-changing', () => editor.set(null))
    window.addEventListener(DASHBOARD_PREFERENCES_CHANGED, (event) => {
      const next = (event as CustomEvent<DashboardPreferences>).detail.themes
      if (!next) editor.set(null)
      preferences.set(next ?? DEFAULT_DASHBOARD_THEMES)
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
    const next = removeDashboardTheme(current, id)
    if (next !== current) save(next)
  }

  function startEditor(mode: 'new' | 'duplicate' | 'edit', id = ORIGINAL_DASHBOARD_THEME): void {
    const source = resolveDashboardTheme(id, installed())
    if (mode === 'edit' && !installed().some(theme => theme.id === id))
      return

    editor.set(createDashboardThemeDraft(source, mode))
  }

  function editDraft(update: (theme: DashboardTheme) => DashboardTheme): void {
    const draft = editor()
    if (draft) editor.set({ ...draft, value: update(draft.value) })
  }

  function saveDraft(): DashboardTheme | undefined {
    const draft = editor()
    if (!draft) return

    const current = preferences()
    const theme = parseInstalledDashboardTheme(draft.value)
    if (draft.editing && !current.installed.some(installed => installed.id === theme.id))
      throw new Error('This theme was removed. Duplicate a theme to create a new copy.')

    const next = installDashboardTheme(current, theme, !draft.editing)
    batch(() => {
      save(next)
      editor.set(null)
    })
    return theme
  }

  return {
    preferences,
    active,
    installed,
    tint,
    sectionNavigation,
    select,
    setTint,
    reset,
    install,
    remove,
    sync: () => preferences.set(read()),
    editor,
    startEditor,
    editDraft,
    saveDraft,
    cancelEditor: () => editor.set(null),
  }
})

export function useDashboardThemes(): typeof dashboardThemeStore {
  return dashboardThemeStore
}
