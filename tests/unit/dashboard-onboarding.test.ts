import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { toSvg } from 'ts-qr-codes'
import { dashboardOnboardingDevices } from '../../storage/framework/defaults/resources/functions/dashboard/onboarding-devices'
import {
  DASHBOARD_ONBOARDING_VERSION,
  dashboardDeviceStep,
  dashboardOnboardingResult,
  dashboardOnboardingSteps,
  needsDashboardOnboarding,
} from '../../storage/framework/defaults/views/dashboard/composables/dashboard-onboarding'

describe('dashboard onboarding', () => {
  test('shows unfinished tours and later versions', () => {
    const timestamp = '2026-01-01T00:00:00.000Z'
    const completed = dashboardOnboardingResult('completed', timestamp)
    const skipped = dashboardOnboardingResult('skipped', timestamp)
    expect(completed).toEqual({ version: DASHBOARD_ONBOARDING_VERSION, completedAt: timestamp, skippedAt: null })
    expect(skipped).toEqual({ version: DASHBOARD_ONBOARDING_VERSION, completedAt: null, skippedAt: timestamp })
    expect(needsDashboardOnboarding(undefined)).toBe(true)
    expect(needsDashboardOnboarding({ ...completed, completedAt: null })).toBe(true)
    expect(needsDashboardOnboarding(completed)).toBe(false)
    expect(needsDashboardOnboarding(skipped)).toBe(false)
    expect(needsDashboardOnboarding({ ...completed, version: DASHBOARD_ONBOARDING_VERSION - 1 })).toBe(true)
  })

  test('skips steps whose required feature is unavailable', () => {
    const [welcome, theme, yourApp, finish] = dashboardOnboardingSteps()
    const enabled = { id: 'enabled', title: 'Enabled add-on', when: () => true }
    const disabled = { id: 'disabled', title: 'Disabled add-on', when: () => false }
    expect(dashboardOnboardingSteps([welcome!, theme!, yourApp!, disabled, enabled, finish!])).toEqual([welcome!, theme!, yourApp!, enabled, finish!])
  })

  test('only offers desktop commands to the local viewer and a dashboard URL to a signed-in deployment', () => {
    const configured = 'https://operator:password@dashboard.example.com//app?token=old#settings'
    const local = dashboardOnboardingDevices('local', configured)
    expect(local).toEqual({ mode: 'local' })
    expect(dashboardOnboardingSteps([dashboardDeviceStep(local)]).map(step => step.id)).toEqual(['devices'])

    const deployed = dashboardOnboardingDevices(7, configured)
    const url = 'https://dashboard.example.com//app'
    const svg = toSvg(url, { size: 208, title: 'Open the dashboard' })
    expect(deployed).toEqual({ mode: 'deployed', url, qr: `data:image/svg+xml,${encodeURIComponent(svg)}` })
    expect(dashboardOnboardingDevices(undefined, configured)).toBeNull()
  })

  test('leaves out the step for a deployed viewer without a reachable dashboard URL', () => {
    for (const url of [undefined, 'not a url', 'file:///tmp/app', 'localhost', 'http://127.0.3.5:3000', 'https://stacks.localhost.', 'http://[::1]:3000', 'http://0.0.0.0', 'http://[::]']) {
      expect(dashboardOnboardingDevices(7, url)).toBeNull()
      expect(dashboardOnboardingSteps([dashboardDeviceStep(dashboardOnboardingDevices(7, url))])).toEqual([])
    }
  })

  test('reserves block size on the Your app step so async setup results do not shift Continue (stacksjs/stacks#3709)', () => {
    const onboarding = readFileSync(
      resolve('storage/framework/defaults/resources/components/Dashboard/DashboardOnboarding.stx'),
      'utf8',
    )
    const appStep = readFileSync(
      resolve('storage/framework/defaults/resources/components/Dashboard/DashboardOnboardingApp.stx'),
      'utf8',
    )

    expect(onboarding).toContain('class="onboarding-step onboarding-step-app"')
    expect(onboarding).toContain('.onboarding-step-app { block-size: clamp(5rem, 45vh, 28rem); }')
    expect(appStep).toContain('[data-onboarding-app] {\n  block-size: clamp(5rem, 45vh, 28rem);\n}')
    expect(appStep).toContain('max-block-size: 100%;')
  })
})
