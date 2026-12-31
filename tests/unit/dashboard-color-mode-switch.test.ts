import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { dashboardSource } from './dashboard-source'
import { resolve } from 'node:path'

/**
 * The dashboard's light and dark switch.
 *
 * Color mode could be chosen only on Settings, Appearance: three clicks from
 * any page, and named on none of them, so people reported having no way to set
 * it at all. A switch in the top bar, and in the phone header, now flips the
 * dashboard between light and dark in one press. It saves the same preference
 * the settings page edits, so the two always agree.
 */
const appearancePath = resolve('storage/framework/defaults/views/dashboard/composables/useAppearance.ts')
const layout = dashboardSource(resolve('storage/framework/defaults/views/dashboard/layouts/default.stx'), 'utf8')
const switchFile = resolve('storage/framework/defaults/resources/components/Dashboard/DashboardColorModeSwitch.stx')

/** A region of the layout with its project-mode-only blocks taken out. */
function everyModeRegion(start: string, end: string): string {
  const from = layout.indexOf(start)
  const to = layout.indexOf(end, from)
  expect(from).toBeGreaterThan(-1)
  expect(to).toBeGreaterThan(from)
  return layout.slice(from, to).replace(/@if\(dashboardProject\.enabled\)[\s\S]*?@endif/g, '')
}

// A browser on a device set to dark, in place before the store first loads,
// as it is on a real page.
let win: any
const names = ['window', 'document', 'localStorage'] as const
const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)

beforeAll(async () => {
  const { Window } = await import('very-happy-dom')
  win = new Window({ url: 'http://localhost/' })
  win.matchMedia = (media: string) => ({ matches: true, media, addEventListener() {}, removeEventListener() {} })
  for (const name of names)
    Object.defineProperty(globalThis, name, { configurable: true, value: name === 'window' ? win : win[name] })
})

afterAll(async () => {
  for (const [name, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  }

  await win.happyDOM.abort()
})

describe('oppositeColorMode', () => {
  test('flips an explicit choice', async () => {
    const { oppositeColorMode } = await import(appearancePath)
    expect(oppositeColorMode('light', false)).toBe('dark')
    expect(oppositeColorMode('light', true)).toBe('dark')
    expect(oppositeColorMode('dark', false)).toBe('light')
    expect(oppositeColorMode('dark', true)).toBe('light')
  })

  test('from System, goes to the opposite of what the device shows, so the first press always changes the page', async () => {
    const { oppositeColorMode } = await import(appearancePath)
    expect(oppositeColorMode('system', true)).toBe('light')
    expect(oppositeColorMode('system', false)).toBe('dark')
  })
})

describe('toggleColorMode', () => {
  test('flips the page, saves the choice, and tells the switch which side it is on', async () => {
    const { APPEARANCE_STORAGE_KEY, useAppearance } = await import(appearancePath)
    const appearance = useAppearance()
    const root = win.document.documentElement
    const saved = () => JSON.parse(win.localStorage.getItem(APPEARANCE_STORAGE_KEY)).colorMode

    expect(appearance.colorMode()).toBe('system')
    expect(appearance.isDark()).toBe(true)

    appearance.toggleColorMode()
    expect(appearance.colorMode()).toBe('light')
    expect(saved()).toBe('light')
    expect(appearance.isDark()).toBe(false)
    expect(root.classList.contains('dark')).toBe(false)

    appearance.toggleColorMode()
    expect(appearance.colorMode()).toBe('dark')
    expect(saved()).toBe('dark')
    expect(appearance.isDark()).toBe(true)
    expect(root.classList.contains('dark')).toBe(true)
  })
})

describe('the switch', () => {
  test('is in the desktop top bar on every dashboard, not only in project mode', () => {
    expect(everyModeRegion('<main data-stx-content', '@slot(\'content\')')).toContain('<DashboardColorModeSwitch />')
  })

  test('is in the phone header on every dashboard', () => {
    expect(everyModeRegion('<MobileSidebar', '</MobileSidebar>')).toContain('<DashboardColorModeSwitch />')
  })

  test('is a labelled toggle button that reports whether dark is on', () => {
    expect(existsSync(switchFile)).toBe(true)
    const switchSource = dashboardSource(switchFile, 'utf8')
    expect(switchSource).toContain('aria-label="Dark mode"')
    expect(switchSource).toMatch(/:aria-pressed="String\(appearance\.isDark\(\)\)"/)
    expect(switchSource).toContain('@click="appearance.toggleColorMode()"')
  })
})

describe('dashboard motion preference', () => {
  test('applies and saves the selected timing, then restores Natural', async () => {
    const { APPEARANCE_STORAGE_KEY, useAppearance } = await import(appearancePath)
    const appearance = useAppearance()
    const root = win.document.documentElement
    const saved = () => JSON.parse(win.localStorage.getItem(APPEARANCE_STORAGE_KEY)).animation

    expect(appearance.animation()).toBe('natural')

    for (const mode of ['snappy', 'off'] as const) {
      appearance.setAnimation(mode)
      expect(appearance.animation()).toBe(mode)
      expect(root.dataset.dashboardMotion).toBe(mode)
      expect(saved()).toBe(mode)
    }

    appearance.reset()
    expect(appearance.animation()).toBe('natural')
    expect(root.dataset.dashboardMotion).toBe('natural')
    expect(saved()).toBe('natural')
  })
})
