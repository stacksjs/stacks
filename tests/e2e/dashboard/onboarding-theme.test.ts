import type { Cdp } from '@stacksjs/testing/browser'
import { click, navigate, waitFor } from '@stacksjs/testing/browser'
import { expect, test } from 'bun:test'
import { dashboardE2EAvailable, startDashboardE2E } from './harness'

const stage = '[data-onboarding-theme]'
const next = '[data-dashboard-onboarding] .onboarding-primary:not(:disabled)'
const preview = 'iframe[title="Live dashboard preview"]'

function card(side: 'dark' | 'light', id: string): string {
  return `[data-theme-side="${side}"] button[data-theme-id="${id}"]`
}

async function press(cdp: Cdp, key: string, code: string, keyCode: number): Promise<void> {
  const event = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...event, ...(key === ' ' ? { text: ' ' } : {}) })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event })
}

test.skipIf(!dashboardE2EAvailable)('onboarding previews and saves both themes and the sidebar style', async () => {
  const e2e = await startDashboardE2E({ onboarding: true })
  const { browser: { cdp }, origin } = e2e
  try {
    const setSystemAppearance = (value: 'light' | 'dark') => cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value }],
    })
    await setSystemAppearance('light')
    await navigate(cdp, `${origin}/onboarding`)
    await click(cdp, next)
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${stage} [data-color-modes] button[aria-pressed="true"]'))`), 15_000)
    expect(await cdp.evaluate(`document.querySelector('${stage} [data-color-modes] button[aria-pressed="true"]').innerText`)).toBe('Auto')
    expect(await cdp.evaluate(`document.querySelectorAll('${stage} [data-theme-side="light"] button').length`)).toBe(8)

    await waitFor(() => cdp.evaluate<boolean>(`document.activeElement?.id === 'onboarding-title'
      && document.querySelector('[data-dashboard-onboarding]')?.getAttribute('data-onboarding-step') === 'theme'`), 5_000, { label: 'Theme step heading focus' })
    await cdp.evaluate(`document.querySelector('${card('light', 'original')}').focus()`)
    await press(cdp, 'ArrowRight', 'ArrowRight', 39)
    expect(await cdp.evaluate('document.activeElement.dataset.themeId')).toBe('system-cleaner')
    expect(await cdp.evaluate(`document.querySelector('${card('light', 'original')}').getAttribute('aria-pressed')`)).toBe('true')
    await press(cdp, ' ', 'Space', 32)
    await waitFor(() => cdp.evaluate(`document.querySelector('${card('light', 'system-cleaner')}').getAttribute('aria-pressed') === 'true'`), 10_000)

    await click(cdp, { selector: `${stage} button`, text: 'More themes' })
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${card('dark', 'stacks-deep-sound')}'))`), 10_000)
    expect(await cdp.evaluate('location.pathname')).toBe('/onboarding')
    await click(cdp, card('light', 'stacks-claywork'))
    await click(cdp, card('dark', 'stacks-deep-sound'))
    const arc = 'button:has([data-style="arc"])'
    await click(cdp, `${stage} ${arc}`)

    for (const [side, id] of [['light', 'stacks-claywork'], ['dark', 'stacks-deep-sound']] as const) {
      await setSystemAppearance(side)
      await waitFor(() => cdp.evaluate(`(() => {
        const embedded = document.querySelector('${preview}')?.contentDocument?.documentElement?.dataset
        const top = document.documentElement.dataset
        return top.dashboardTheme === '${id}' && top.dashboardLayout === 'inset' && top.dashboardSidebarOverride === 'arc'
          && embedded?.dashboardTheme === '${id}' && embedded?.dashboardLayout === 'inset' && embedded?.dashboardSidebarOverride === 'arc'
      })()`), 10_000)
    }

    for (let step = 0; step < 6 && await cdp.evaluate('location.pathname') === '/onboarding'; step++) {
      const before = await cdp.evaluate('document.querySelector("[data-dashboard-onboarding]").dataset.onboardingStep')
      await click(cdp, next)
      await waitFor(() => cdp.evaluate(`location.pathname !== '/onboarding' || document.querySelector("[data-dashboard-onboarding]").dataset.onboardingStep !== ${JSON.stringify(before)}`), 10_000)
    }
    await waitFor(() => cdp.evaluate('location.pathname === "/" && !!document.querySelector("[data-dashboard-web-sidebar]")'), 30_000, { label: 'the dashboard after finishing onboarding' })
    expect(await cdp.evaluate('({ mode: document.documentElement.dataset.colorMode, theme: document.documentElement.dataset.dashboardTheme, systemDark: matchMedia("(prefers-color-scheme: dark)").matches })')).toEqual({
      mode: 'system',
      theme: 'stacks-deep-sound',
      systemDark: true,
    })
    await navigate(cdp, `${origin}/settings/appearance`)
    for (const selector of [card('light', 'stacks-claywork'), card('dark', 'stacks-deep-sound'), arc])
      await waitFor(() => cdp.evaluate(`document.querySelector('${selector}')?.getAttribute('aria-pressed') === 'true'`), 10_000)

    const preferences = (await (await fetch(`${origin}/api/dashboard/preferences`)).json()).preferences
    expect(preferences.appearance.sidebarStyle).toBe('arc')
    expect(preferences.themes).toMatchObject({ light: 'stacks-claywork', dark: 'stacks-deep-sound' })
    expect(preferences.onboarding.completedAt).toEqual(expect.any(String))
  }
  finally {
    await e2e.close()
  }
}, 240_000)
