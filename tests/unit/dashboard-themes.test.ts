import { expect, test } from 'bun:test'
import { Window } from 'very-happy-dom'
import { parseDashboardPreferences } from '../../storage/framework/defaults/views/dashboard/composables/dashboard-preferences'
import {
  applyDashboardTheme,
  DASHBOARD_THEME_STORAGE_KEY,
  ORIGINAL_DASHBOARD_PALETTE,
  readDashboardThemes,
  SYSTEM_CLEANER_THEME,
} from '../../storage/framework/defaults/views/dashboard/composables/dashboard-themes'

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
