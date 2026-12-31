import type { DashboardAppIcon } from './dashboard-app-icon'
import type { DashboardThemePreferences } from './dashboard-themes'
import { DASHBOARD_APP_ICON_OPTIONS } from './dashboard-app-icon'
import { DEFAULT_DASHBOARD_THEMES, MAX_INSTALLED_THEMES, ORIGINAL_DASHBOARD_THEME, parseInstalledDashboardTheme, resolveDashboardTheme } from './dashboard-themes'

export type SidebarStyle = 'macos' | 'arc'
export type ColorMode = 'light' | 'dark' | 'system'

export function isColorMode(value: unknown): value is ColorMode {
  return value === 'light' || value === 'dark' || value === 'system'
}

export function resolvesToDark(mode: ColorMode, systemDark: boolean): boolean {
  return mode === 'system' ? systemDark : mode === 'dark'
}

export const DASHBOARD_ANIMATIONS = ['snappy', 'natural', 'off'] as const
export type DashboardAnimation = typeof DASHBOARD_ANIMATIONS[number]
export const DEFAULT_DASHBOARD_ANIMATION: DashboardAnimation = 'natural'

export function isDashboardAnimation(value: unknown): value is DashboardAnimation {
  return DASHBOARD_ANIMATIONS.some(animation => animation === value)
}

export const DASHBOARD_DESKTOP_PRESENCES = ['dock', 'menubar', 'both'] as const
export type DashboardDesktopPresence = typeof DASHBOARD_DESKTOP_PRESENCES[number]
export const DEFAULT_DASHBOARD_DESKTOP_PRESENCE: DashboardDesktopPresence = 'dock'

export function isDashboardDesktopPresence(value: unknown): value is DashboardDesktopPresence {
  return DASHBOARD_DESKTOP_PRESENCES.some(presence => presence === value)
}

export interface AppearancePreferences {
  sidebarStyle: SidebarStyle
  themeSidebarOverride?: boolean
  colorMode: ColorMode
  hiddenSections: string[]
  animation?: DashboardAnimation
  appIcon?: DashboardAppIcon
  desktopPresence?: DashboardDesktopPresence
  openAtLogin?: boolean
}

export interface OnboardingPreferences {
  version: number
  completedAt: string | null
  skippedAt: string | null
}

export interface DashboardPreferences {
  appearance?: AppearancePreferences
  themes?: DashboardThemePreferences
  onboarding?: OnboardingPreferences
}

export interface DashboardPreferencesResponse {
  scope: string
  preferences: DashboardPreferences
}

export const APPEARANCE_STORAGE_KEY = 'stacks-dashboard-appearance'
export const PREFERENCE_GROUPS = ['appearance', 'themes', 'onboarding'] as const
export type PreferenceGroup = typeof PREFERENCE_GROUPS[number]

export class InvalidDashboardPreference extends TypeError {
  constructor(readonly field: string, message: string) { super(message) }
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new InvalidDashboardPreference(field, 'Enter a preferences object.')

  return value as Record<string, unknown>
}

function choice<const T extends string>(value: unknown, choices: readonly T[], field: string): T {
  if (!choices.includes(value as T))
    throw new InvalidDashboardPreference(field, `Choose ${choices.join(', ')}.`)

  return value as T
}

function parseAppearance(value: unknown): AppearancePreferences {
  const { sidebarStyle, themeSidebarOverride, colorMode, hiddenSections, animation, appIcon, desktopPresence, openAtLogin } = object(value, 'appearance')
  if (!Array.isArray(hiddenSections) || hiddenSections.length > 200 || hiddenSections.some(id => typeof id !== 'string' || !id || id.length > 256))
    throw new InvalidDashboardPreference('appearance.hiddenSections', 'Enter at most 200 section identifiers.')
  if (themeSidebarOverride !== undefined && typeof themeSidebarOverride !== 'boolean')
    throw new InvalidDashboardPreference('appearance.themeSidebarOverride', 'Choose true or false.')
  if (openAtLogin !== undefined && typeof openAtLogin !== 'boolean')
    throw new InvalidDashboardPreference('appearance.openAtLogin', 'Choose true or false.')

  return {
    sidebarStyle: choice(sidebarStyle, ['macos', 'arc'], 'appearance.sidebarStyle'),
    ...(themeSidebarOverride === true ? { themeSidebarOverride } : {}),
    colorMode: choice(colorMode, ['system', 'light', 'dark'], 'appearance.colorMode'),
    hiddenSections: [...new Set(hiddenSections)] as string[],
    ...(animation === undefined ? {} : { animation: choice(animation, DASHBOARD_ANIMATIONS, 'appearance.animation') }),
    ...(appIcon === undefined ? {} : { appIcon: choice(appIcon, DASHBOARD_APP_ICON_OPTIONS.map(icon => icon.id), 'appearance.appIcon') }),
    ...(desktopPresence === undefined ? {} : { desktopPresence: choice(desktopPresence, DASHBOARD_DESKTOP_PRESENCES, 'appearance.desktopPresence') }),
    ...(openAtLogin === undefined ? {} : { openAtLogin }),
  }
}

function parseThemes(value: unknown): DashboardThemePreferences {
  const { active, installed, light, dark, tint } = object(value, 'themes')
  if (!Array.isArray(installed) || installed.length > MAX_INSTALLED_THEMES)
    throw new InvalidDashboardPreference('themes.installed', `Save up to ${MAX_INSTALLED_THEMES} custom themes.`)

  const themes = installed.map((theme, index) => {
    try { return parseInstalledDashboardTheme(theme) }
    catch (error) { throw new InvalidDashboardPreference(`themes.installed.${index}`, (error as Error).message) }
  })
  if (new Set(themes.map(theme => theme.id)).size !== themes.length)
    throw new InvalidDashboardPreference('themes.installed', 'Use a different ID for each custom theme.')

  function selection(value: unknown, field: string): string {
    if (value === ORIGINAL_DASHBOARD_THEME) return value

    const theme = resolveDashboardTheme(value, themes)
    if (!theme) throw new InvalidDashboardPreference(field, 'Choose a bundled or installed theme.')

    return theme.id
  }

  if (tint !== undefined && typeof tint !== 'boolean')
    throw new InvalidDashboardPreference('themes.tint', 'Enter true or false.')

  return {
    installed: themes,
    light: selection(light === undefined ? active ?? DEFAULT_DASHBOARD_THEMES.light : light, 'themes.light'),
    dark: selection(dark === undefined ? active ?? DEFAULT_DASHBOARD_THEMES.dark : dark, 'themes.dark'),
    tint: tint ?? DEFAULT_DASHBOARD_THEMES.tint,
  }
}

function parseOnboarding(value: unknown): OnboardingPreferences {
  const { version, completedAt, skippedAt } = object(value, 'onboarding')
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1)
    throw new InvalidDashboardPreference('onboarding.version', 'Enter a positive whole number.')

  function timestamp(value: unknown, field: string): string | null {
    if (value === null) return null
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value)))
      throw new InvalidDashboardPreference(field, 'Enter an ISO 8601 timestamp or null.')

    return new Date(value).toISOString()
  }

  return { version, completedAt: timestamp(completedAt, 'onboarding.completedAt'), skippedAt: timestamp(skippedAt, 'onboarding.skippedAt') }
}

export function parseDashboardPreferences(value: unknown): DashboardPreferences {
  const input = object(value, 'preferences')

  for (const key of Object.keys(input)) {
    if (!PREFERENCE_GROUPS.includes(key as PreferenceGroup))
      throw new InvalidDashboardPreference(`preferences.${key}`, 'Unknown preference group.')
  }

  return {
    ...(Object.hasOwn(input, 'appearance') ? { appearance: parseAppearance(input.appearance) } : {}),
    ...(Object.hasOwn(input, 'themes') ? { themes: parseThemes(input.themes) } : {}),
    ...(Object.hasOwn(input, 'onboarding') ? { onboarding: parseOnboarding(input.onboarding) } : {}),
  }
}
