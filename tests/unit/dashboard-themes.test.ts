import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Window } from 'very-happy-dom'
import {
  createDashboardThemeDraft,
  DASHBOARD_THEME_COLOR_LABELS,
  DASHBOARD_THEME_CONTRAST_PAIRS,
  DASHBOARD_THEME_MIN_CONTRAST,
  dashboardThemeContrastRatio,
  dashboardThemeContrastWarnings,
  previewDashboardTheme,
  readDashboardThemeJson,
} from '../../storage/framework/defaults/views/dashboard/composables/dashboard-theme-editor'
import { parseDashboardPreferences } from '../../storage/framework/defaults/views/dashboard/composables/dashboard-preferences'
import {
  applyDashboardTheme,
  BUNDLED_DASHBOARD_THEMES,
  DASHBOARD_THEME_STORAGE_KEY,
  DEFAULT_DASHBOARD_THEMES,
  installDashboardTheme,
  ORIGINAL_DASHBOARD_PALETTE,
  parseDashboardTheme,
  parseInstalledDashboardTheme,
  readDashboardThemes,
  removeDashboardTheme,
  STUDIO_THEME,
  SYSTEM_CLEANER_THEME,
} from '../../storage/framework/defaults/views/dashboard/composables/dashboard-themes'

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
  expect(readDashboardThemes(localStorage)).toEqual({ light: lookalike.id, dark: STUDIO_THEME.id, installed: [], tint: true })
})

test('a dashboard nobody has themed starts on Studio, and a saved Original stays', () => {
  const { localStorage } = new Window()
  expect(readDashboardThemes(localStorage)).toMatchObject({ light: STUDIO_THEME.id, dark: STUDIO_THEME.id })
  localStorage.setItem(DASHBOARD_THEME_STORAGE_KEY, JSON.stringify({ light: 'original', dark: 'original' }))
  expect(readDashboardThemes(localStorage)).toMatchObject({ light: 'original', dark: 'original' })
  expect(parseDashboardPreferences({ themes: { installed: [] } }).themes).toMatchObject({ light: STUDIO_THEME.id, dark: STUDIO_THEME.id })
  expect(STUDIO_THEME).toMatchObject({ layout: 'inset', navigation: 'badges' })
})

test('Studio is Stacks blue, and its badges take the accent in every section', () => {
  expect([STUDIO_THEME.light.accent, STUDIO_THEME.light.accentFill]).toEqual(['#1747c9', '#1747c9'])
  expect([STUDIO_THEME.dark.accent, STUDIO_THEME.dark.accentFill]).toEqual(['#7ea3ff', '#2f5fe6'])
  const css = readFileSync(new URL('../../storage/framework/defaults/styles/dashboard-theme.css', import.meta.url), 'utf8')
  expect(css).toContain('--dashboard-badge: var(--dashboard-tile, var(--dashboard-accent-fill));')
  expect(css).not.toMatch(/data-dashboard-navigation="badges"\][^{]*data-section-id[^{]*\{[^}]*--dashboard-tile/)
})

test('bundled theme text meets WCAG AA contrast in both palettes', () => {
  for (const theme of BUNDLED_DASHBOARD_THEMES) {
    for (const side of ['light', 'dark'] as const) {
      const palette = theme[side]
      for (const [foreground, background] of DASHBOARD_THEME_CONTRAST_PAIRS) {
        expect(dashboardThemeContrastRatio(palette[foreground], palette[background]), `${theme.name} (${side}) ${foreground} on ${background}`).toBeGreaterThanOrEqual(DASHBOARD_THEME_MIN_CONTRAST)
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

test('duplicate a bundled theme, edit the copy and round-trip its exported JSON', () => {
  const bundled = BUNDLED_DASHBOARD_THEMES[0]!
  const copy = createDashboardThemeDraft(bundled, 'duplicate').value
  expect(copy.id).not.toBe(bundled.id)
  expect(copy.id).not.toBe(createDashboardThemeDraft(bundled, 'duplicate').value.id)
  expect(copy.name).toBe(`${bundled.name} Copy`)
  expect(copy.light).toEqual(bundled.light)

  const edited = { ...copy, name: 'Garden', layout: 'flush', light: { ...copy.light, canvas: '#fafafa' } } as const
  expect(parseInstalledDashboardTheme(readDashboardThemeJson(JSON.stringify(edited)))).toEqual(edited)
  expect(bundled.light.canvas).not.toBe(edited.light.canvas)
  expect(() => parseInstalledDashboardTheme(readDashboardThemeJson('{"light":{}}'))).toThrow('Set the theme version to 1.')
  expect(() => readDashboardThemeJson('invalid JSON')).toThrow('Enter valid theme JSON.')
})

test('edits follow the theme ID without replacing a separately selected dark theme', () => {
  const theme = createDashboardThemeDraft().value
  const saved = { ...installDashboardTheme(DEFAULT_DASHBOARD_THEMES, theme), dark: SYSTEM_CLEANER_THEME.id }
  const edited = { ...theme, name: 'Renamed' }
  const updated = installDashboardTheme(saved, edited, false)
  expect(updated).toMatchObject({ light: theme.id, dark: SYSTEM_CLEANER_THEME.id, installed: [edited] })
  expect(removeDashboardTheme(updated, theme.id)).toMatchObject({ light: STUDIO_THEME.id, dark: SYSTEM_CLEANER_THEME.id, installed: [] })
  expect(removeDashboardTheme({ ...updated, dark: theme.id }, theme.id)).toMatchObject({ light: STUDIO_THEME.id, dark: STUDIO_THEME.id, installed: [] })
})

test('draft color previews use safe values and report the exact pairs that need more contrast', () => {
  const draft = createDashboardThemeDraft(SYSTEM_CLEANER_THEME, 'duplicate')
  const value = { ...draft.value, light: { ...draft.value.light, canvas: '#ffffff', text: '#ffffff', accent: 'url(untrusted)' } }
  const preview = previewDashboardTheme({ ...draft, value })
  expect(preview.light.accent).toBe(SYSTEM_CLEANER_THEME.light.accent)
  expect(preview.light.canvas).toBe('#ffffff')
  expect(dashboardThemeContrastRatio('#ffffff', '#000000')).toBe(21)
  expect(dashboardThemeContrastWarnings(preview)).toContainEqual({ side: 'light', foreground: 'text', background: 'canvas', ratio: 1 })
  expect(() => parseInstalledDashboardTheme(value)).toThrow('Use a six-digit hex color for light.accent.')
  expect(parseInstalledDashboardTheme(preview)).toEqual(preview)
})

test('the dashboard theme reference matches the parsed fields and palette labels', async () => {
  const guide = await Bun.file(new URL('../../docs/dashboard/themes.md', import.meta.url)).text()
  const root = guide.slice(guide.indexOf('## Theme file format'))
  const [themeTable, paletteTable] = root.split('| Palette field |')
  const fields = (table: string) => Object.fromEntries(
    [...table.matchAll(/^\| `([a-zA-Z]+)` \| ([^|]+?) \|/gm)].map(([, key, label]) => [key, label]),
  )
  const theme = parseDashboardTheme(SYSTEM_CLEANER_THEME)
  expect(Object.keys(fields(themeTable!)).sort()).toEqual(Object.keys(theme).sort())
  expect(Object.keys(fields(paletteTable!)).sort()).toEqual(Object.keys(theme.light).sort())
  expect(Object.keys(fields(paletteTable!)).sort()).toEqual(Object.keys(theme.dark).sort())
  expect(fields(paletteTable!)).toEqual(DASHBOARD_THEME_COLOR_LABELS)
})
