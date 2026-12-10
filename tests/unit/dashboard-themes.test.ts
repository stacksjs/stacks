import { expect, test } from 'bun:test'
import { Window } from 'very-happy-dom'
import { parseDashboardPreferences } from '../../storage/framework/defaults/views/dashboard/composables/dashboard-preferences'
import {
  applyDashboardTheme,
  BUNDLED_DASHBOARD_THEMES,
  DASHBOARD_THEME_STORAGE_KEY,
  ORIGINAL_DASHBOARD_PALETTE,
  parseDashboardTheme,
  parseInstalledDashboardTheme,
  readDashboardThemes,
  SYSTEM_CLEANER_THEME,
} from '../../storage/framework/defaults/views/dashboard/composables/dashboard-themes'

function relativeLuminance(hex: string): number {
  const [red, green, blue] = [1, 3, 5].map((start) => {
    const channel = Number.parseInt(hex.slice(start, start + 2), 16) / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!
}

function contrastRatio(foreground: string, background: string): number {
  const first = relativeLuminance(foreground)
  const second = relativeLuminance(background)
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
}

test('bundled themes use unique IDs and pass the theme manifest parser', () => {
  const ids = new Set(BUNDLED_DASHBOARD_THEMES.map(theme => theme.id))
  expect(ids.size).toBeGreaterThan(12)
  expect(ids.size).toBe(BUNDLED_DASHBOARD_THEMES.length)
  expect(ids.has('original')).toBe(false)
  for (const theme of BUNDLED_DASHBOARD_THEMES) {
    expect(parseDashboardTheme(theme)).toEqual(theme)
    expect(theme.description?.length).toBeGreaterThan(0)
  }
})

test('bundled IDs remain reserved in uploaded themes and account preferences', () => {
  const lookalike = { ...BUNDLED_DASHBOARD_THEMES[1]!, name: 'Replacement' }
  expect(() => parseInstalledDashboardTheme(lookalike)).toThrow('belongs to a bundled theme')
  expect(() => parseDashboardPreferences({ themes: { light: lookalike.id, dark: 'original', installed: [lookalike] } })).toThrow('belongs to a bundled theme')
  const { localStorage } = new Window()
  localStorage.setItem(DASHBOARD_THEME_STORAGE_KEY, JSON.stringify({ light: lookalike.id, installed: [lookalike] }))
  expect(readDashboardThemes(localStorage)).toEqual({ light: lookalike.id, dark: 'original', installed: [], tint: true })
})

test('bundled theme text meets WCAG AA contrast in both palettes', () => {
  const pairs = [
    ['text', 'canvas'],
    ['text', 'surface'],
    ['muted', 'surface'],
    ['accentText', 'accentFill'],
    ['heroText', 'heroStart'],
    ['heroText', 'heroEnd'],
  ] as const
  for (const theme of BUNDLED_DASHBOARD_THEMES) {
    for (const side of ['light', 'dark'] as const) {
      const palette = theme[side]
      for (const [foreground, background] of pairs) {
        expect(contrastRatio(palette[foreground], palette[background]), `${theme.name} (${side}) ${foreground} on ${background}`).toBeGreaterThanOrEqual(4.5)
      }
    }
  }
})

test('a legacy active theme becomes the light and dark theme in storage and account preferences', () => {
  const { localStorage } = new Window()
  const saved = { active: 'system-cleaner', installed: [] }
  const expected = { light: 'system-cleaner', dark: 'system-cleaner', installed: [], tint: true }
  localStorage.setItem(DASHBOARD_THEME_STORAGE_KEY, JSON.stringify(saved))
  expect(readDashboardThemes(localStorage)).toEqual(expected)
  expect(parseDashboardPreferences({ themes: saved }).themes).toEqual(expected)

  const pair = { light: 'system-cleaner', dark: 'original', installed: [], tint: false }
  localStorage.setItem(DASHBOARD_THEME_STORAGE_KEY, JSON.stringify(pair))
  expect(readDashboardThemes(localStorage)).toEqual(pair)
  expect(parseDashboardPreferences({ themes: pair }).themes).toEqual(pair)
})

test('each CSS color pairs the chosen light and dark palettes and layout follows the rendered side', () => {
  const { document } = new Window()
  const root = document.documentElement as unknown as HTMLElement
  const light = SYSTEM_CLEANER_THEME
  const dark = {
    ...light,
    id: 'midnight',
    name: 'Midnight',
    layout: 'flush',
    navigation: 'tiles',
    overview: 'panel',
    radius: 6,
    light: { ...light.light, window: '#123456' },
    dark: { ...light.dark, text: '#ffffff', window: '#012345' },
  } as const
  const prefs = { light: light.id, dark: dark.id, installed: [dark], tint: true }
  for (const [side, rendered] of [['light', light], ['dark', dark]] as const) {
    applyDashboardTheme(root, prefs, side)
    expect(root.dataset.dashboardTheme).toBe(rendered.id)
    expect(root.dataset.dashboardLayout).toBe(rendered.layout)
    expect(root.dataset.dashboardNavigation).toBe(rendered.navigation)
    expect(root.dataset.dashboardOverview).toBe(rendered.overview)
    expect(root.style.getPropertyValue('--dashboard-radius')).toBe(`${rendered.radius}px`)
    for (const [key, color] of Object.entries(light.light)) {
      const property = key.replace(/[A-Z]/g, segment => `-${segment.toLowerCase()}`)
      expect(root.style.getPropertyValue(`--dashboard-${property}`)).toBe(`light-dark(${color}, ${dark.dark[key as keyof typeof dark.dark]})`)
    }
  }

  applyDashboardTheme(root, { ...prefs, dark: 'original', tint: false }, 'light')
  expect(root.style.getPropertyValue('--dashboard-window')).toBe(`light-dark(${light.light.window}, ${ORIGINAL_DASHBOARD_PALETTE.dark.window})`)
  expect(root.dataset.dashboardTint).toBe('false')
  applyDashboardTheme(root, { ...prefs, dark: 'original' }, 'dark')
  expect(root.dataset.dashboardTheme).toBe('original')
  expect(root.hasAttribute('data-dashboard-layout')).toBe(false)
  expect(root.hasAttribute('data-dashboard-navigation')).toBe(false)
  expect(root.hasAttribute('data-dashboard-overview')).toBe(false)
  expect(root.style.getPropertyValue('--dashboard-window')).toBe('')
  expect(root.style.getPropertyValue('--dashboard-radius')).toBe('')
})

test('an explicit sidebar layout overrides both themes without replacing their palettes', () => {
  const { document } = new Window()
  const root = document.documentElement as unknown as HTMLElement
  const light = BUNDLED_DASHBOARD_THEMES.find(theme => theme.layout === 'flush')!
  const dark = BUNDLED_DASHBOARD_THEMES.find(theme => theme.layout === 'inset')!
  const preferences = { light: light.id, dark: dark.id, installed: [], tint: true }
  applyDashboardTheme(root, preferences, 'light', 'arc')
  expect(root.dataset.dashboardTheme).toBe(light.id)
  expect(root.dataset.dashboardLayout).toBe('inset')
  expect(root.dataset.dashboardSidebarOverride).toBe('arc')
  expect(root.style.getPropertyValue('--dashboard-window')).toBe(`light-dark(${light.light.window}, ${dark.dark.window})`)
  applyDashboardTheme(root, preferences, 'dark', 'macos')
  expect(root.dataset.dashboardTheme).toBe(dark.id)
  expect(root.dataset.dashboardLayout).toBe('flush')
  applyDashboardTheme(root, preferences, 'dark')
  expect(root.dataset.dashboardLayout).toBe('inset')
  expect(root.hasAttribute('data-dashboard-sidebar-override')).toBe(false)

  const appearance = { sidebarStyle: 'arc', colorMode: 'system', hiddenSections: [] }
  expect(parseDashboardPreferences({ appearance }).appearance).toEqual(appearance)
  expect(parseDashboardPreferences({ appearance: { ...appearance, themeSidebarOverride: true } }).appearance)
    .toEqual({ ...appearance, themeSidebarOverride: true })
  expect(() => parseDashboardPreferences({ appearance: { ...appearance, themeSidebarOverride: 'true' } }))
    .toThrow('Choose true or false.')
})
