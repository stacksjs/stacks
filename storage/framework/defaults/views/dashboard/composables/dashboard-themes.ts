import { DASHBOARD_THEME_LIBRARY } from './dashboard-theme-library'

export const DASHBOARD_THEME_STORAGE_KEY = 'stacks-dashboard-themes'
export const ORIGINAL_DASHBOARD_THEME = 'original'
export const MAX_THEME_FILE_SIZE = 16_384
export const MAX_INSTALLED_THEMES = 24

const paletteKeys = [
  'window', 'canvas', 'surface', 'surfaceMuted', 'text', 'muted', 'border',
  'accent', 'accentFill', 'accentText', 'heroStart', 'heroEnd', 'heroText',
] as const

export type DashboardThemeColor = typeof paletteKeys[number]
type ThemePalette = Record<DashboardThemeColor, string>

export interface DashboardTheme {
  version: 1
  id: string
  name: string
  description?: string
  layout: 'flush' | 'inset'
  navigation: 'plain' | 'tiles' | 'badges' | 'sections'
  overview: 'panel' | 'immersive'
  radius: number
  light: ThemePalette
  dark: ThemePalette
}

export type DashboardThemeSide = 'light' | 'dark'

export interface DashboardThemePreferences {
  light: string
  dark: string
  installed: DashboardTheme[]
  tint: boolean
}

/**
 * The app's own theme (`dashboard.brand.theme`), or undefined.
 *
 * Read from a global so that one module serves both sides: the server sets it
 * from the config, and writes it at the top of the theme script, which runs
 * before anything else on a page.
 */
export function brandDashboardTheme(): DashboardTheme | undefined {
  const theme = (globalThis as typeof globalThis & { __stacksDashboardTheme?: unknown }).__stacksDashboardTheme
  if (!theme)
    return undefined

  try {
    return parseDashboardTheme(theme)
  }
  catch {
    // The server refuses a theme that is not one, and says why.
    return undefined
  }
}

/** Looked up when read: a page loads this module before the script that names the app's theme. */
export const DEFAULT_DASHBOARD_THEMES: DashboardThemePreferences = {
  get light() { return brandDashboardTheme()?.id ?? STUDIO_THEME.id },
  get dark() { return brandDashboardTheme()?.id ?? STUDIO_THEME.id },
  installed: [],
  tint: true,
}

// Original keeps its existing per-surface CSS. These representative shell
// colors let its previews and mixed palettes use the same keys as custom themes.
export const ORIGINAL_DASHBOARD_PALETTE: Record<DashboardThemeSide, ThemePalette> = {
  light: {
    window: '#f2f2f4',
    canvas: '#f6f6f9',
    surface: '#ffffff',
    surfaceMuted: '#f3f3f5',
    text: '#202024',
    muted: '#56565f',
    border: '#dadade',
    accent: '#0863ce',
    accentFill: '#0863ce',
    accentText: '#ffffff',
    heroStart: '#e4e4eb',
    heroEnd: '#ececf1',
    heroText: '#202024',
  },
  dark: {
    window: '#1c1c1e',
    canvas: '#121318',
    surface: '#27272a',
    surfaceMuted: '#2b2b2e',
    text: '#f1f1f3',
    muted: '#b2b2bb',
    border: '#3b3b42',
    accent: '#6db4ff',
    accentFill: '#216cdf',
    accentText: '#ffffff',
    heroStart: '#2d2e36',
    heroEnd: '#23242b',
    heroText: '#f1f1f3',
  },
}

export const SYSTEM_CLEANER_THEME: DashboardTheme = {
  version: 1,
  id: 'system-cleaner',
  name: 'System Cleaner',
  description: 'A violet overview, a flat sidebar, and color-coded section pages.',
  layout: 'inset',
  navigation: 'sections',
  overview: 'immersive',
  radius: 14,
  light: {
    window: '#e7e7ec',
    canvas: '#f5f5f7',
    surface: '#ffffff',
    surfaceMuted: '#eeeef1',
    text: '#1d1d1f',
    muted: '#55555b',
    border: '#d9d9e0',
    accent: '#692bc7',
    accentFill: '#6d28d9',
    accentText: '#ffffff',
    heroStart: '#6a2fb8',
    heroEnd: '#27114e',
    heroText: '#ffffff',
  },
  dark: {
    window: '#111113',
    canvas: '#1a1a1c',
    surface: '#242426',
    surfaceMuted: '#2c2c2e',
    text: '#f5f5f7',
    muted: '#b8b8bf',
    border: '#3b3b42',
    accent: '#c48bff',
    accentFill: '#7a2fe0',
    accentText: '#ffffff',
    heroStart: '#542593',
    heroEnd: '#200d3b',
    heroText: '#ffffff',
  },
}

/** What a dashboard looks like until its app or its viewer picks something else. */
export const STUDIO_THEME: DashboardTheme = {
  version: 1,
  id: 'stacks-studio',
  name: 'Studio',
  description: 'A floating page beside glass rows, icon badges, and quiet cards.',
  layout: 'inset',
  navigation: 'badges',
  overview: 'panel',
  radius: 10,
  light: {
    window: '#eff1f6',
    canvas: '#fdfdfe',
    surface: '#ffffff',
    surfaceMuted: '#f3f4f7',
    text: '#20242c',
    muted: '#5d6472',
    border: '#e2e5eb',
    accent: '#1747c9',
    accentFill: '#1747c9',
    accentText: '#ffffff',
    heroStart: '#e3eafc',
    heroEnd: '#f5f8fe',
    heroText: '#20242c',
  },
  dark: {
    window: '#171b22',
    canvas: '#11151b',
    surface: '#1d222a',
    surfaceMuted: '#262c36',
    text: '#e3e8f1',
    muted: '#9aa4b3',
    border: '#303743',
    accent: '#7ea3ff',
    accentFill: '#2f5fe6',
    accentText: '#ffffff',
    heroStart: '#1a2c5c',
    heroEnd: '#151b26',
    heroText: '#eef3fc',
  },
}

export const BUNDLED_DASHBOARD_THEMES: readonly DashboardTheme[] = [STUDIO_THEME, SYSTEM_CLEANER_THEME, ...DASHBOARD_THEME_LIBRARY]

/** The themes a person can pick without installing one: the app's own first. */
export function bundledDashboardThemes(): readonly DashboardTheme[] {
  const brand = brandDashboardTheme()
  return brand ? [brand, ...BUNDLED_DASHBOARD_THEMES] : BUNDLED_DASHBOARD_THEMES
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function isDashboardThemeColor(value: unknown): value is string {
  return typeof value === 'string' && value.length === 7 && /^#[\da-f]{6}$/i.test(value)
}

function readPalette(value: unknown, mode: string): ThemePalette {
  const input = record(value)
  const palette = {} as ThemePalette

  for (const key of paletteKeys) {
    const color = input[key]
    if (!isDashboardThemeColor(color))
      throw new Error(`Use a six-digit hex color for ${mode}.${key}.`)

    palette[key] = color.toLowerCase()
  }

  return palette
}

export function parseDashboardTheme(value: unknown): DashboardTheme {
  const { version, id, name, description, layout, navigation, overview = 'panel', radius, light, dark } = record(value)
  if (version !== 1)
    throw new Error('Set the theme version to 1.')
  if (typeof id !== 'string' || id !== id.trim() || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || id.length > 48)
    throw new Error('Use a theme ID of up to 48 lowercase letters, digits, and hyphens. Start with a letter.')
  if (typeof name !== 'string' || !name.trim() || name.length > 64)
    throw new Error('Enter a theme name of up to 64 characters.')
  if (description !== undefined && (typeof description !== 'string' || description.length > 180))
    throw new Error('Keep the description to 180 characters or fewer.')
  if (layout !== 'flush' && layout !== 'inset')
    throw new Error('Choose either flush or inset for layout.')
  if (navigation !== 'plain' && navigation !== 'tiles' && navigation !== 'badges' && navigation !== 'sections')
    throw new Error('Choose plain, tiles, badges, or sections for navigation.')
  if (overview !== 'panel' && overview !== 'immersive')
    throw new Error('Choose either panel or immersive for overview.')
  if (typeof radius !== 'number' || !Number.isInteger(radius) || radius < 0 || radius > 24)
    throw new Error('Set the radius to a whole number from 0 to 24.')

  return { version, id, name: name.trim(), description: description?.trim(), layout, navigation, overview, radius, light: readPalette(light, 'light'), dark: readPalette(dark, 'dark') }
}

export function parseInstalledDashboardTheme(value: unknown): DashboardTheme {
  const theme = parseDashboardTheme(value)
  if (theme.id === ORIGINAL_DASHBOARD_THEME || bundledDashboardThemes().some(bundled => bundled.id === theme.id))
    throw new Error('Choose a new ID. That ID belongs to a bundled theme.')

  return theme
}

export function resolveDashboardTheme(id: unknown, installed: readonly DashboardTheme[]): DashboardTheme | undefined {
  return bundledDashboardThemes().find(theme => theme.id === id) ?? installed.find(theme => theme.id === id)
}

export function readDashboardThemes(storage: Pick<Storage, 'getItem'>): DashboardThemePreferences {
  const installed = new Map<string, DashboardTheme>()

  try {
    const saved = record(JSON.parse(storage.getItem(DASHBOARD_THEME_STORAGE_KEY) || '{}'))

    if (Array.isArray(saved.installed)) {
      for (const input of saved.installed.slice(0, MAX_INSTALLED_THEMES)) {
        try {
          const theme = parseInstalledDashboardTheme(input)
          installed.set(theme.id, theme)
        }
        catch {
          // An outdated or damaged installation should not hide valid themes.
        }
      }
    }

    const themes = [...installed.values()]
    const selection = (id: unknown) => id === ORIGINAL_DASHBOARD_THEME ? id : resolveDashboardTheme(id, themes)?.id ?? DEFAULT_DASHBOARD_THEMES.light
    return {
      light: selection(saved.light ?? saved.active),
      dark: selection(saved.dark ?? saved.active),
      installed: themes,
      tint: typeof saved.tint === 'boolean' ? saved.tint : DEFAULT_DASHBOARD_THEMES.tint,
    }
  }
  catch {
    return DEFAULT_DASHBOARD_THEMES
  }
}

export function installDashboardTheme(prefs: DashboardThemePreferences, theme: DashboardTheme, select = true): DashboardThemePreferences {
  const index = prefs.installed.findIndex(installed => installed.id === theme.id)
  const installed = [...prefs.installed]

  if (index === -1) {
    if (installed.length >= MAX_INSTALLED_THEMES)
      throw new Error(`Remove an installed theme first. This account can store ${MAX_INSTALLED_THEMES} themes.`)

    installed.push(theme)
  }
  else {
    installed[index] = theme
  }

  return { ...prefs, installed, ...(select && { light: theme.id, dark: theme.id }) }
}

export function removeDashboardTheme(preferences: DashboardThemePreferences, id: string): DashboardThemePreferences {
  const installed = preferences.installed.filter(theme => theme.id !== id)
  if (installed.length === preferences.installed.length)
    return preferences

  return {
    ...preferences,
    light: preferences.light === id ? DEFAULT_DASHBOARD_THEMES.light : preferences.light,
    dark: preferences.dark === id ? DEFAULT_DASHBOARD_THEMES.dark : preferences.dark,
    installed,
  }
}

export function applyDashboardTheme(root: HTMLElement, preferences: DashboardThemePreferences, side: DashboardThemeSide, sidebar?: 'macos' | 'arc'): void {
  const lightTheme = resolveDashboardTheme(preferences.light, preferences.installed)
  const darkTheme = resolveDashboardTheme(preferences.dark, preferences.installed)
  const light = lightTheme?.light ?? ORIGINAL_DASHBOARD_PALETTE.light
  const dark = darkTheme?.dark ?? ORIGINAL_DASHBOARD_PALETTE.dark
  const rendered = side === 'dark' ? darkTheme : lightTheme

  root.dataset.dashboardTheme = rendered?.id ?? ORIGINAL_DASHBOARD_THEME
  root.dataset.dashboardTint = String(preferences.tint)

  for (const key of paletteKeys) {
    const property = key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)
    // Preserve Original's existing CSS fallbacks when its side is showing.
    const name = `--dashboard-${property}`
    const color = `light-dark(${light[key]}, ${dark[key]})`
    if (rendered && root.style.getPropertyValue(name) !== color)
      root.style.setProperty(name, color)
    else if (!rendered)
      root.style.removeProperty(name)
  }

  if (rendered) {
    root.dataset.dashboardLayout = sidebar === 'arc' ? 'inset' : sidebar === 'macos' ? 'flush' : rendered.layout
    if (sidebar)
      root.dataset.dashboardSidebarOverride = sidebar
    else
      root.removeAttribute('data-dashboard-sidebar-override')
    root.dataset.dashboardNavigation = rendered.navigation
    root.dataset.dashboardOverview = rendered.overview
    root.style.setProperty('--dashboard-radius', `${rendered.radius}px`)
  }
  else {
    root.removeAttribute('data-dashboard-layout')
    root.removeAttribute('data-dashboard-sidebar-override')
    root.removeAttribute('data-dashboard-navigation')
    root.removeAttribute('data-dashboard-overview')
    root.style.removeProperty('--dashboard-radius')
  }
}
