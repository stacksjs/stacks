import type { Cdp } from '@stacksjs/testing/browser'
import type { DashboardE2E } from './harness'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { click, launch, navigate, waitFor } from '@stacksjs/testing/browser'
import process from 'node:process'
import { dashboardE2EAvailable, startDashboardE2E } from './harness'

async function press(cdp: Cdp, key: string, code: string, windowsVirtualKeyCode: number, modifiers = 0): Promise<void> {
  const event = { key, code, windowsVirtualKeyCode, modifiers }
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...event })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event })
}

async function waitForStep(cdp: Cdp, step: 'Welcome' | 'Theme' | 'Your app' | 'Devices' | 'Finish'): Promise<void> {
  await waitFor(async () => await cdp.evaluate<boolean>(`document.querySelector('[data-onboarding-progress]')?.textContent.startsWith(${JSON.stringify(step)})`) || null, 15_000, { label: `${step} onboarding step` })
  await waitFor(() => cdp.evaluate<boolean>('document.activeElement?.id === "onboarding-title"'), 5_000, { label: `${step} heading focus` })
}

async function waitForDashboard(cdp: Cdp): Promise<void> {
  await waitFor(async () => await cdp.evaluate<boolean>(`location.pathname === '/' && Boolean(document.querySelector('[data-dashboard-web-sidebar]'))`) || null, 30_000, { label: 'overview' })
}

describe.skipIf(!dashboardE2EAvailable)('dashboard onboarding', () => {
  let e2e: DashboardE2E | undefined

  beforeAll(async () => {
    e2e = await startDashboardE2E({ onboarding: true })
  }, 180_000)

  afterAll(async () => {
    await e2e?.close()
  })

  test('first visit, keyboard and pointer navigation, persistent completion and reopening', async () => {
    const { cdp } = e2e!.browser
    const { origin } = e2e!
    await navigate(cdp, origin)
    await waitForStep(cdp, 'Welcome')
    await waitFor(async () => await cdp.evaluate<boolean>(`Boolean(document.querySelector('iframe[title="Live dashboard preview"]')?.contentDocument?.querySelector('[data-dashboard-web-sidebar]'))`) || null, 15_000, { label: 'live dashboard preview' })

    await click(cdp, { selector: 'button', text: 'Continue' })
    await waitForStep(cdp, 'Theme')
    await click(cdp, { selector: 'button', text: 'Back' })
    await waitForStep(cdp, 'Welcome')
    await press(cdp, 'Enter', 'Enter', 13)
    await waitForStep(cdp, 'Theme')
    await press(cdp, 'Enter', 'Enter', 13, 8)
    await waitForStep(cdp, 'Welcome')
    await press(cdp, ' ', 'Space', 32)
    await waitForStep(cdp, 'Theme')
    await click(cdp, { selector: 'button', text: 'Continue' })
    await waitForStep(cdp, 'Your app')
    await click(cdp, { selector: 'button', text: 'Continue' })
    await waitForStep(cdp, 'Devices')
    expect(await cdp.evaluate(`Array.from(document.querySelectorAll('.onboarding-step code'), command => command.textContent)`)).toEqual(['buddy dev:dashboard', 'buddy dev:tray'])
    expect(await cdp.evaluate(`document.querySelector('img[alt="QR code for the dashboard URL"]')`)).toBe(null)
    await click(cdp, { selector: 'button', text: 'Continue' })
    await waitForStep(cdp, 'Finish')
    expect(await cdp.evaluate(`[...document.querySelectorAll('.onboarding-shortcuts kbd')].map(key => key.textContent)`)).toEqual([
      'Cmd/Ctrl + K', 'Cmd/Ctrl + ,', 'Alt + Shift + L', 'Alt + Shift + B',
    ])
    await click(cdp, { selector: 'button', text: 'Open dashboard' })
    await waitForDashboard(cdp)
    await navigate(cdp, origin)
    await waitForDashboard(cdp)

    const profile = await launch({ viewport: { width: 390, height: 844 } })
    try {
      await navigate(profile.cdp, origin)
      await waitForDashboard(profile.cdp)
      await navigate(profile.cdp, `${origin}/onboarding`)
      await waitForStep(profile.cdp, 'Welcome')
      expect(await profile.cdp.evaluate(`document.querySelector('[data-dashboard-onboarding] iframe')`)).toBe(null)
    }
    finally {
      await profile.close()
    }

    const priorMode = await cdp.evaluate('document.documentElement.dataset.colorMode')
    await press(cdp, 'L', 'KeyL', 76, 9)
    expect(await cdp.evaluate('document.documentElement.dataset.colorMode')).not.toBe(priorMode)
    const priorSidebar = await cdp.evaluate('document.documentElement.dataset.stxSidebarCollapsed')
    await press(cdp, 'B', 'KeyB', 66, 9)
    expect(await cdp.evaluate('document.documentElement.dataset.stxSidebarCollapsed')).not.toBe(priorSidebar)
    await press(cdp, 'k', 'KeyK', 75, process.platform === 'darwin' ? 4 : 2)
    await click(cdp, { selector: '[role="option"], button, a', text: 'Show onboarding' })
    await waitForStep(cdp, 'Welcome')
    await press(cdp, 'Escape', 'Escape', 27)
    await waitForDashboard(cdp)
    await navigate(cdp, origin)
    await waitForDashboard(cdp)
    const preferences = await (await fetch(`${origin}/api/dashboard/preferences`)).json()
    expect(preferences.preferences.onboarding.skippedAt).toEqual(expect.any(String))

    await waitFor(() => cdp.evaluate<boolean>('document.readyState === "complete"'), 10_000, { label: 'dashboard ready for shortcuts' })
    await press(cdp, ',', 'Comma', 188, process.platform === 'darwin' ? 4 : 2)
    await waitFor(async () => {
      if (await cdp.evaluate<boolean>(`location.pathname.startsWith('/settings')`))
        return true
      const { targetInfos } = await cdp.send<{ targetInfos: Array<{ type: string, url: string }> }>('Target.getTargets')
      return targetInfos.some(target => target.type === 'page' && target.url.startsWith(`${origin}/settings`)) || null
    }, 15_000, { label: 'settings shortcut' })
    await navigate(cdp, `${origin}/settings/appearance`)
    await click(cdp, { selector: 'button', text: 'Show onboarding' })
    await waitForStep(cdp, 'Welcome')
  }, 180_000)
})
