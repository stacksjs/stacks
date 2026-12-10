import { expect } from 'bun:test'
import { click, launch, navigate, waitFor } from '../../../testing/src/browser'

export async function verifyDashboardPreferencePaint(origin: string): Promise<void> {
  const browser = await launch()
  let second: Awaited<ReturnType<typeof launch>> | undefined
  try {
    const cdp = browser.cdp
    expect((await fetch(`${origin}/api/ready`)).status).toBe(200)
    await navigate(cdp, `${origin}/order-test`)
    await waitFor(() => cdp.evaluate('document.documentElement.dataset.dashboardTheme === "system-cleaner"'))
    expect(await cdp.evaluate('document.documentElement.dataset.colorMode')).toBe('dark')
    await click(cdp, { selector: '[data-dashboard-color-mode-switch]' })
    await waitFor(() => cdp.evaluate(`fetch('/api/dashboard/preferences')
      .then(response => response.json())
      .then(body => body.preferences.appearance.colorMode === 'light')`))
    second = await launch()
    await second.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `requestAnimationFrame(function readPaint() {
        if (!document.querySelector('main')) return requestAnimationFrame(readPaint)
        globalThis.preferenceAtFirstPaint = {
          colorMode: document.documentElement.dataset.colorMode,
          theme: document.documentElement.dataset.dashboardTheme,
        }
      })`,
    })
    await navigate(second.cdp, `${origin}/order-test`)
    expect(await second.cdp.evaluate('globalThis.preferenceAtFirstPaint')).toEqual({ colorMode: 'light', theme: 'system-cleaner' })
  }
  finally {
    await second?.close()
    await browser.close()
  }
}
