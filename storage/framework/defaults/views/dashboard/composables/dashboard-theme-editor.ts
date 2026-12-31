import type { DashboardTheme, DashboardThemeColor, DashboardThemeSide } from './dashboard-themes'
import { isDashboardThemeColor, MAX_THEME_FILE_SIZE, ORIGINAL_DASHBOARD_PALETTE, ORIGINAL_DASHBOARD_THEME } from './dashboard-themes'

export const DASHBOARD_THEME_COLOR_LABELS = {
  window: 'Window frame',
  canvas: 'Page background',
  surface: 'Cards and dialogs',
  surfaceMuted: 'Subtle card background',
  text: 'Main text',
  muted: 'Secondary text',
  border: 'Borders',
  accent: 'Links and focus outlines',
  accentFill: 'Primary button background',
  accentText: 'Primary button text',
  heroStart: 'Overview gradient start',
  heroEnd: 'Overview gradient end',
  heroText: 'Overview banner text',
} as const satisfies Record<DashboardThemeColor, string>

const colorKeys = Object.keys(DASHBOARD_THEME_COLOR_LABELS) as DashboardThemeColor[]

export const DASHBOARD_THEME_CONTRAST_PAIRS = [
  ['text', 'canvas'],
  ['text', 'surface'],
  ['muted', 'surface'],
  ['accentText', 'accentFill'],
  ['heroText', 'heroStart'],
  ['heroText', 'heroEnd'],
] as const

export const DASHBOARD_THEME_MIN_CONTRAST = 4.5

export interface DashboardThemeDraft {
  value: DashboardTheme
  initial: DashboardTheme
  editing: boolean
}

const editableOriginal: DashboardTheme = {
  version: 1,
  id: ORIGINAL_DASHBOARD_THEME,
  name: 'The Original',
  layout: 'flush',
  navigation: 'plain',
  overview: 'panel',
  radius: 12,
  ...ORIGINAL_DASHBOARD_PALETTE,
}

export function createDashboardThemeDraft(theme?: DashboardTheme, mode: 'new' | 'duplicate' | 'edit' = 'new'): DashboardThemeDraft {
  const source = theme ?? editableOriginal
  const editing = mode === 'edit'
  const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
  const value = {
    ...source,
    id: editing ? source.id : `custom-${randomId()}`,
    name: mode === 'duplicate' ? `${source.name.slice(0, 59)} Copy` : editing ? source.name : 'Untitled theme',
    light: { ...source.light },
    dark: { ...source.dark },
  }
  return { value, initial: value, editing }
}

export function previewDashboardTheme({ value, initial }: DashboardThemeDraft): DashboardTheme {
  const previewPalette = (side: DashboardThemeSide) => {
    const palette = { ...initial[side] }

    for (const key of colorKeys) {
      if (isDashboardThemeColor(value[side][key]))
        palette[key] = value[side][key]
    }

    return palette
  }
  return {
    ...value,
    radius: Number.isInteger(value.radius) && value.radius >= 0 && value.radius <= 24 ? value.radius : initial.radius,
    light: previewPalette('light'),
    dark: previewPalette('dark'),
  }
}

function relativeLuminance(hex: string): number {
  const [red, green, blue] = [1, 3, 5].map((start) => {
    const channel = Number.parseInt(hex.slice(start, start + 2), 16) / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!
}

export function dashboardThemeContrastRatio(foreground: string, background: string): number {
  const first = relativeLuminance(foreground)
  const second = relativeLuminance(background)
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
}

export function dashboardThemeContrastWarnings(theme: DashboardTheme) {
  return (['light', 'dark'] as const).flatMap((side) => {
    const palette = theme[side]
    return DASHBOARD_THEME_CONTRAST_PAIRS.flatMap(([foreground, background]) => {
      if (!isDashboardThemeColor(palette[foreground]) || !isDashboardThemeColor(palette[background]))
        return []

      const ratio = dashboardThemeContrastRatio(palette[foreground], palette[background])
      return ratio < DASHBOARD_THEME_MIN_CONTRAST
        ? [{ side, foreground, background, ratio }]
        : []
    })
  })
}

export function readDashboardThemeJson(source: string): unknown {
  if (new TextEncoder().encode(source).length > MAX_THEME_FILE_SIZE)
    throw new Error('Use theme JSON smaller than 16 KB.')

  try {
    return JSON.parse(source)
  }
  catch {
    throw new Error('Enter valid theme JSON.')
  }
}
