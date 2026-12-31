export const DEFAULT_PALETTE = [
  '#3b82f6',
  '#10b981',
  '#f59e0b',
  '#ef4444',
  '#8b5cf6',
  '#ec4899',
  '#14b8a6',
  '#f97316',
  '#6366f1',
  '#84cc16',
] as const

export type PaletteColor = (typeof DEFAULT_PALETTE)[number]

export function paletteColor(index: number): PaletteColor {
  const len = DEFAULT_PALETTE.length
  const safeIndex = Number.isFinite(index) ? ((Math.trunc(index) % len) + len) % len : 0
  return DEFAULT_PALETTE[safeIndex] ?? DEFAULT_PALETTE[0]
}

export function withAlpha(color: string, alpha: number): string {
  const safeAlpha = Number.isFinite(alpha) ? Math.min(1, Math.max(0, alpha)) : 1

  if (color.startsWith('#')) {
    let hex = color.slice(1).trim()
    if (!/^[0-9a-f]+$/i.test(hex))
      return color

    if (hex.length === 3 || hex.length === 4) {
      hex = hex.split('').map(ch => ch + ch).join('')
    }

    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16)
      const g = Number.parseInt(hex.slice(2, 4), 16)
      const b = Number.parseInt(hex.slice(4, 6), 16)
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        return `rgba(${r}, ${g}, ${b}, ${safeAlpha})`
      }
    }

    return color
  }

  const rgbMatch = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/.exec(color.trim())
  if (rgbMatch) {
    return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${safeAlpha})`
  }

  return color
}
