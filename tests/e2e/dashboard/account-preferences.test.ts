import type { Cdp } from '@stacksjs/testing/browser'
import { click, launch, navigate, settle, waitFor } from '@stacksjs/testing/browser'
import { expect, test } from 'bun:test'
import { dashboardE2EAvailable, signIn, startDashboardE2E } from './harness'

async function readPreferences(cdp: Cdp) {
  return await cdp.evaluate<{ scope: string, preferences: { appearance?: { colorMode: string }, themes?: { dark: string }, onboarding?: { skippedAt: string } } }>(
    `fetch('/api/dashboard/preferences').then((response) => {
      if (!response.ok) throw new Error('Dashboard preferences returned HTTP ' + response.status)
      return response.json()
    })`,
  )
}

test.skipIf(!dashboardE2EAvailable)('a new browser shows the signed-in account’s preferences on its first dashboard frame', async () => {
  const e2e = await startDashboardE2E({ deployed: true, onboarding: true })
  try {
    const { browser: { cdp }, origin } = e2e
    await signIn(e2e)
    expect((await readPreferences(cdp)).preferences).toEqual({})
    await navigate(cdp, `${origin}/onboarding`)
    await click(cdp, { selector: 'button', text: 'Skip' })
    await waitFor(() => cdp.evaluate('location.pathname === "/"'), 20_000, { label: 'dashboard after skipping onboarding' })

    await navigate(cdp, `${origin}/settings/appearance`)
    await click(cdp, { selector: '[aria-label="Color mode"] button', text: 'Dark' })
    await click(cdp, '[data-theme-side="dark"] [data-theme-id="system-cleaner"]')
    const saved = await waitFor(async () => {
      const result = await readPreferences(cdp)
      const { appearance, themes, onboarding } = result.preferences
      return appearance?.colorMode === 'dark' && themes?.dark === 'system-cleaner' && onboarding?.skippedAt ? result : null
    }, 15_000, { label: 'account preferences to reach the database' })

    const profile = await launch({ shared: false, viewport: { width: 1280, height: 900 } })
    try {
      await profile.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] })
      await profile.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `requestAnimationFrame(function observeDashboard() {
          if (location.pathname !== '/') return
          if (!document.querySelector('[data-dashboard-web-sidebar]')) return requestAnimationFrame(observeDashboard)
          globalThis.firstDashboardFrame = {
            mode: document.documentElement.dataset.colorMode,
            theme: document.documentElement.dataset.dashboardTheme,
            scheme: getComputedStyle(document.documentElement).colorScheme,
          }
        })`,
      })
      await navigate(profile.cdp, `${origin}/login`)
      expect(await profile.cdp.evaluate('localStorage.getItem("stacks-dashboard-appearance")')).toBeNull()
      await signIn({ ...e2e, browser: profile })
      const frame = await waitFor(() => profile.cdp.evaluate('globalThis.firstDashboardFrame ?? null'), 20_000, { label: 'the first dashboard frame in the new profile' })
      expect(frame).toEqual({ mode: 'dark', theme: 'system-cleaner', scheme: 'dark' })
      expect(await readPreferences(profile.cdp)).toEqual(saved)
    }
    finally {
      await profile.close()
    }
  }
  finally {
    await e2e.close()
  }
}, 240_000)

test.skipIf(!dashboardE2EAvailable)('an expired session clears preferences without opening onboarding over the current deep link', async () => {
  const e2e = await startDashboardE2E({ deployed: true, onboarding: true })
  try {
    const { browser: { cdp }, origin } = e2e
    await signIn(e2e)
    await navigate(cdp, `${origin}/onboarding`)
    await click(cdp, { selector: 'button', text: 'Skip' })
    await waitFor(() => cdp.evaluate('location.pathname === "/"'), 20_000, { label: 'dashboard after skipping onboarding' })
    await waitFor(async () => (await readPreferences(cdp)).preferences.onboarding?.skippedAt, 20_000)
    const destination = '/settings/appearance?locale=de'
    await navigate(cdp, origin + destination)
    await waitFor(() => cdp.evaluate("Boolean(localStorage.getItem('stacks-dashboard-onboarding'))"), 10_000)
    const documents: string[] = []
    await cdp.send('Network.enable')
    cdp.on('Network.requestWillBeSent', ({ type, request }) => {
      if (type === 'Document') documents.push(new URL(request.url).pathname)
    })
    await cdp.send('Network.clearBrowserCookies')
    await cdp.evaluate("window.dispatchEvent(new Event('focus'))")
    await waitFor(() => cdp.evaluate("!localStorage.getItem('stacks-dashboard-preference-scope')"), 10_000, { label: 'expired dashboard preferences to clear' })
    expect(await settle(cdp)).toBe(true)
    expect(documents).not.toContain('/onboarding')
    expect(await cdp.evaluate('location.pathname + location.search')).toBe(destination)
  }
  finally {
    await e2e.close()
  }
}, 180_000)
