/**
 * useAppearance — the dashboard's shell appearance preferences.
 *
 * Per-viewer settings written as attributes on `<html>`. Everything downstream — the sidebar
 * skin, the floating content card, the color palette — is CSS keyed on those
 * attributes, which is what makes switching instant and total instead of
 * per-page.
 *
 *   sidebarStyle   'macos' | 'arc'   the whole shell's look
 *   colorMode      'light' | 'dark' | 'system'
 *   animation      'snappy' | 'natural' | 'off'
 *
 * Plus per-viewer visibility for each navigation section. `config/dashboard.ts`
 * decides which sections a PROJECT has; this decides which of those a PERSON
 * wants to look at. They compose: hiding a section here can only ever remove a
 * row the project already enabled.
 *
 * ## Why attributes on `<html>`, and why localStorage
 *
 * The alternative was to pass the choice down to `<Sidebar theme>` and let the
 * component render it, which is where a sidebar theme belongs. Two things rule
 * that out. `theme` is a server-rendered prop and this preference is per-viewer
 * and client-side, so switching it would need a round trip — the shell would
 * change on the next navigation rather than under the cursor. And the parts of
 * "Arc" that matter most here — the content pane floating on the sidebar's
 * background, inset and rounded on every side — are the SHELL's business, not
 * the sidebar's; no theme prop can reach them.
 *
 * So the dashboard owns the appearance and skins the shared component. When the
 * package ships `arc`, `sidebarThemeFor()` starts returning it and the row skin
 * in the layout becomes redundant — the shell rules stay either way.
 *
 * The browser cache holds the server preferences for the layout's native
 * `@appearanceBootstrap` directive to apply before first paint.
 *
 * @module
 */
import type { AppearancePreferences, ColorMode, DashboardAnimation, DashboardDesktopPresence, DashboardPreferences, SidebarStyle } from './dashboard-preferences'
import { defineStore, state } from '@stacksjs/stx'
import { applyDashboardAppIcon, dashboardAppIconUrl, DEFAULT_DASHBOARD_APP_ICON, isDashboardAppIcon, type DashboardAppIcon } from './dashboard-app-icon'
import { applyDesktopAppIcon, applyDesktopOpenAtLogin, applyDesktopPresence } from './dashboard-desktop-shell'
import {
  APPEARANCE_STORAGE_KEY,
  DEFAULT_DASHBOARD_ANIMATION,
  DEFAULT_DASHBOARD_DESKTOP_PRESENCE,
  isColorMode,
  isDashboardAnimation,
  isDashboardDesktopPresence,
  resolvesToDark,
} from './dashboard-preferences'
import { dashboardPreferences, DASHBOARD_PREFERENCES_CHANGED } from './useDashboardPreferences'

export { APPEARANCE_STORAGE_KEY, isColorMode, resolvesToDark } from './dashboard-preferences'

export type { AppearancePreferences, ColorMode, DashboardDesktopPresence, SidebarStyle } from './dashboard-preferences'

export const DEFAULT_APPEARANCE: AppearancePreferences = {
  sidebarStyle: 'macos',
  colorMode: 'system',
  hiddenSections: [],
}

/**
 * Sidebar WIDTH is deliberately not a preference here.
 *
 * The Sidebar component owns it: the width is a server-rendered prop, and the
 * controller rewrites both the pane width and the shell's width variable every
 * time the collapse state changes. A viewer preference layered on top would be
 * silently reverted by the next collapse toggle, so it would have been a
 * setting that works until you touch something else. If it is wanted, it
 * belongs in the component as a prop the controller respects.
 */

/**
 * The catalogue the settings UI renders.
 *
 * Descriptions are deliberately about what the viewer will SEE rather than
 * about the implementation — "the content floats on the sidebar's color" is
 * checkable by looking at the screen; "uses the arc theme" is not.
 */
export interface SidebarStyleOption {
  /**
   * Named `id`, not `value`.
   *
   * stx special-cases a `.value` field when unwrapping a loop item — reading
   * `option.value` inside a `:for` hands back the ITEM, not the field. The
   * settings page iterates these, so a field called `value` silently persisted
   * the whole option object as the preference.
   */
  id: SidebarStyle
  label: string
  description: string
}

export const SIDEBAR_STYLE_OPTIONS: SidebarStyleOption[] = [
  {
    id: 'macos',
    label: 'macOS',
    description: 'A Finder-style source list. Rows run edge to edge and the '
      + 'selected one takes the system accent. Content sits flush against the sidebar.',
  },
  {
    id: 'arc',
    label: 'Arc',
    description: 'A tinted panel with rounded rows. The selected row lifts into '
      + 'a white card, and the content floats above the panel, inset on every side.',
  },
]

/** Same `id`-not-`value` rule as above — these are iterated too. */
export const COLOR_MODE_OPTIONS: Array<{ id: ColorMode, label: string, icon: string }> = [
  { id: 'system', label: 'Auto', icon: 'i-hugeicons-computer' },
  { id: 'light', label: 'Light', icon: 'i-hugeicons-sun-03' },
  { id: 'dark', label: 'Dark', icon: 'i-hugeicons-moon-02' },
]

export function isSidebarStyle(value: unknown): value is SidebarStyle {
  return SIDEBAR_STYLE_OPTIONS.some(option => option.id === value)
}

/**
 * Where the top bar's switch goes from `mode`: the opposite of what is on
 * screen. From `system` it reads the device, so the first press always changes
 * the page rather than choosing the side it already shows.
 */
export function oppositeColorMode(mode: ColorMode, systemDark: boolean): 'light' | 'dark' {
  return resolvesToDark(mode, systemDark) ? 'light' : 'dark'
}

function systemPrefersDark(): boolean {
  if (typeof window === 'undefined')
    return false

  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false
}

/**
 * Coerce anything read back out of storage into a valid preference set.
 *
 * Defensive on every field: this parses data a previous version of the
 * dashboard wrote, that a user may have edited by hand, and that a half-shipped
 * release may have left in a shape this build has never seen. A bad value has
 * to degrade to the default, never to a broken shell.
 */
export function normalizeAppearance(raw: unknown): AppearancePreferences {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<AppearancePreferences>

  const sidebarStyle = isSidebarStyle(input.sidebarStyle)
    ? input.sidebarStyle
    : DEFAULT_APPEARANCE.sidebarStyle

  const colorMode = isColorMode(input.colorMode)
    ? input.colorMode
    : DEFAULT_APPEARANCE.colorMode

  return {
    sidebarStyle,
    ...(input.themeSidebarOverride === true ? { themeSidebarOverride: true } : {}),
    colorMode,
    ...(isDashboardAnimation(input.animation) ? { animation: input.animation } : {}),
    ...(isDashboardAppIcon(input.appIcon) ? { appIcon: input.appIcon } : {}),
    ...(isDashboardDesktopPresence(input.desktopPresence) ? { desktopPresence: input.desktopPresence } : {}),
    ...(typeof input.openAtLogin === 'boolean' ? { openAtLogin: input.openAtLogin } : {}),
    hiddenSections: Array.isArray(input.hiddenSections)
      ? input.hiddenSections.filter((id): id is string => typeof id === 'string')
      : [],
  }
}

export function readStoredAppearance(): AppearancePreferences {
  if (typeof window === 'undefined')
    return { ...DEFAULT_APPEARANCE }

  try {
    return normalizeAppearance(JSON.parse(window.localStorage?.getItem(APPEARANCE_STORAGE_KEY) || '{}'))
  }
  catch {
    return { ...DEFAULT_APPEARANCE }
  }
}

/**
 * The `<Sidebar theme>` value for a style.
 *
 * Falls back to `macos` when the installed component does not know the theme,
 * so an older `@stacksjs/components` renders sane rows for the layout's Arc
 * skin to restyle instead of an unstyled list. Pass the package's theme
 * registry in; this stays a pure function so it is testable without the import.
 */
export function sidebarThemeFor(style: SidebarStyle, knownThemes: Record<string, unknown>): string {
  return style in knownThemes ? style : 'macos'
}

/**
 * The preferences themselves live in a STORE, not in module state.
 *
 * Module-level signals looked right and were quietly broken: the layout and the
 * settings page are bundled separately, and each bundle inlines its own copy of
 * this module. Two copies means two independent sets of signals — the settings
 * page wrote to its own, the layout's effect stayed subscribed to another, and
 * toggling a section updated storage while the sidebar sat there unchanged.
 * Only a full reload made it look like it had worked.
 *
 * `defineStore` dedupes by id on `window.stx._stores`, so every bundle that
 * imports this module gets the same instance — which is exactly the framework's
 * own rule: state two places share is a store, not module state.
 *
 * Persistence is the store's, keyed and shaped to match what the layout's
 * `@appearanceBootstrap` and theme asset read under `APPEARANCE_STORAGE_KEY`.
 */
export const appearanceStore = defineStore('appearance', () => {
  const saved = readStoredAppearance()
  const sidebarStyle = state(saved.sidebarStyle)
  const themeSidebarOverride = state(saved.themeSidebarOverride === true)
  const colorMode = state(saved.colorMode)
  const hiddenSections = state(saved.hiddenSections)
  const animation = state(saved.animation ?? DEFAULT_DASHBOARD_ANIMATION)
  const appIcon = state(saved.appIcon ?? DEFAULT_DASHBOARD_APP_ICON)
  const desktopPresence = state(saved.desktopPresence ?? DEFAULT_DASHBOARD_DESKTOP_PRESENCE)
  const openAtLogin = state(saved.openAtLogin === true)
  // What is on screen, for controls that show it: `system` resolved against
  // the device. `apply()` keeps it current.
  const systemDark = state(systemPrefersDark())
  const isDark = state(resolvesToDark(saved.colorMode, systemDark()))

  function snapshot(): AppearancePreferences {
    return {
      sidebarStyle: sidebarStyle(),
      ...(themeSidebarOverride() ? { themeSidebarOverride: true } : {}),
      colorMode: colorMode(),
      hiddenSections: hiddenSections(),
      animation: animation(),
      ...(appIcon() === DEFAULT_DASHBOARD_APP_ICON ? {} : { appIcon: appIcon() }),
      ...(desktopPresence() === DEFAULT_DASHBOARD_DESKTOP_PRESENCE ? {} : { desktopPresence: desktopPresence() }),
      ...(openAtLogin() ? { openAtLogin: true } : {}),
    }
  }

  function persist(): void {
    if (typeof window === 'undefined')
      return

    const next = snapshot()

    try {
      // Save during the interaction so an immediate navigation sees the new
      // value in the synchronous appearance bootstrap.
      window.localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(next))
    }
    catch {
      // The appearance still works in this document if storage is disabled.
    }

    dashboardPreferences.save('appearance', next)
  }

  /**
   * Write the preferences onto `<html>`, where the shell CSS reads them.
   *
   * `colorMode` also toggles the `dark` class, because Crosswind's `dark:`
   * variants are class-based and the whole dashboard is written against them.
   * `system` defers to the OS query rather than picking a side.
   */
  function apply(): void {
    const prefs = snapshot()
    const dark = resolvesToDark(prefs.colorMode, systemDark())
    isDark.set(dark)
    if (typeof document === 'undefined')
      return

    const root = document.documentElement

    root.dataset.appearance = prefs.sidebarStyle
    root.dataset.colorMode = prefs.colorMode
    root.dataset.dashboardMotion = animation()
    applyDashboardAppIcon(document, appIcon())
    root.classList.toggle('dark', dark)

    // Claims ownership of the appearance from the Sidebar component, which
    // otherwise mirrors `prefers-color-scheme` onto the `dark` class and erases
    // an explicit Light/Dark choice the moment it mounts. Its
    // `follow-system-appearance` prop is the primary hand-off; this is the
    // belt-and-braces one, and it is what keeps `system` correct while the
    // component stays out of the way.
    root.dataset.theme = dark ? 'dark' : 'light'
  }

  // Setters validate rather than trust. The store's persistence is restored
  // before this runs, but a hand-edited value would otherwise be applied to the
  // document and written straight back out.
  function setSidebarStyle(style: SidebarStyle): void {
    if (!isSidebarStyle(style))
      return

    sidebarStyle.set(style)
    themeSidebarOverride.set(true)
    persist()
    apply()
  }

  function useThemeSidebar(): void {
    themeSidebarOverride.set(false)
    persist()
    apply()
  }

  function setColorMode(mode: ColorMode): void {
    if (!isColorMode(mode))
      return

    colorMode.set(mode)
    persist()
    apply()
  }

  function setAnimation(value: DashboardAnimation): void {
    if (!isDashboardAnimation(value))
      return

    animation.set(value)
    apply()
    persist()
  }

  function setAppIcon(value: DashboardAppIcon): void {
    if (!isDashboardAppIcon(value)) return

    appIcon.set(value)
    apply()
    void applyDesktopAppIcon(dashboardAppIconUrl(value))
    persist()
  }

  function setDesktopPresence(value: DashboardDesktopPresence): void {
    if (!isDashboardDesktopPresence(value)) return

    desktopPresence.set(value)
    void applyDesktopPresence(value)
    persist()
  }

  function setOpenAtLogin(value: boolean): void {
    if (typeof value !== 'boolean') return

    openAtLogin.set(value)
    void applyDesktopOpenAtLogin(value)
    persist()
  }

  /** Switch between light and dark: the top bar's one-press control. */
  function toggleColorMode(): void {
    setColorMode(oppositeColorMode(colorMode(), systemPrefersDark()))
  }

  function toggleSection(id: string, visible: boolean): void {
    const next = hiddenSections().filter(entry => entry !== id)
    if (!visible)
      next.push(id)
    hiddenSections.set(next)
    persist()
  }

  function isSectionHidden(id: string): boolean {
    return hiddenSections().includes(id)
  }

  function reset(): void {
    sidebarStyle.set(DEFAULT_APPEARANCE.sidebarStyle)
    themeSidebarOverride.set(false)
    colorMode.set(DEFAULT_APPEARANCE.colorMode)
    hiddenSections.set([])
    animation.set(DEFAULT_DASHBOARD_ANIMATION)
    appIcon.set(DEFAULT_DASHBOARD_APP_ICON)
    desktopPresence.set(DEFAULT_DASHBOARD_DESKTOP_PRESENCE)
    openAtLogin.set(false)
    void applyDesktopAppIcon(dashboardAppIconUrl(DEFAULT_DASHBOARD_APP_ICON))
    void applyDesktopPresence(DEFAULT_DASHBOARD_DESKTOP_PRESENCE)
    void applyDesktopOpenAtLogin(false)
    persist()
    apply()
  }

  return {
    sidebarStyle,
    themeSidebarOverride,
    colorMode,
    hiddenSections,
    animation,
    appIcon,
    desktopPresence,
    openAtLogin,
    isDark,
    systemDark,
    isSectionHidden,
    setSidebarStyle,
    useThemeSidebar,
    setColorMode,
    setAnimation,
    setAppIcon,
    setDesktopPresence,
    setOpenAtLogin,
    toggleColorMode,
    toggleSection,
    reset,
    apply,
  }
})

/*
 * `defineStore` hands back the store itself, not a factory that makes one —
 * which is why `useAppearance()` below returns `appearanceStore` directly and
 * `appearanceStore.apply()` is a valid call. `ReturnType<>` therefore had
 * nothing to unwrap and failed its own constraint.
 */
export type AppearanceSnapshot = typeof appearanceStore

/**
 * Keep `system` live.
 *
 * Taking `data-theme` means the Sidebar stops mirroring the OS, so the
 * mirroring happens here instead — otherwise `system` would be resolved once,
 * at load, and changing the OS theme would do nothing until a reload.
 */
function installAppearanceListeners(): void {
  if (typeof window === 'undefined')
    return

  const g = globalThis as typeof globalThis & { __stacksAppearanceListenersInstalled?: boolean }
  if (g.__stacksAppearanceListenersInstalled)
    return

  g.__stacksAppearanceListenersInstalled = true

  function sync(next: AppearancePreferences): void {
    appearanceStore.sidebarStyle.set(next.sidebarStyle)
    appearanceStore.themeSidebarOverride.set(next.themeSidebarOverride === true)
    appearanceStore.colorMode.set(next.colorMode)
    appearanceStore.hiddenSections.set(next.hiddenSections)
    appearanceStore.animation.set(next.animation ?? DEFAULT_DASHBOARD_ANIMATION)
    appearanceStore.appIcon.set(next.appIcon ?? DEFAULT_DASHBOARD_APP_ICON)
    appearanceStore.desktopPresence.set(next.desktopPresence ?? DEFAULT_DASHBOARD_DESKTOP_PRESENCE)
    appearanceStore.openAtLogin.set(next.openAtLogin === true)
    appearanceStore.apply()
  }

  window.addEventListener(DASHBOARD_PREFERENCES_CHANGED, (event) => {
    sync((event as CustomEvent<DashboardPreferences>).detail.appearance ?? DEFAULT_APPEARANCE)
  })

  window.addEventListener('storage', (event) => {
    if (event.key === APPEARANCE_STORAGE_KEY || event.key === null) sync(readStoredAppearance())
  })

  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener('change', (event) => {
    const store = appearanceStore
    store.systemDark.set(event.matches)
    if (store.colorMode() === 'system')
      store.apply()
  })
}

installAppearanceListeners()

export function useAppearance(): AppearanceSnapshot {
  return appearanceStore
}

/** Apply the current preferences to the document. */
export function applyAppearance(): void {
  appearanceStore.apply()
}
