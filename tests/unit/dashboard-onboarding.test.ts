import { describe, expect, test } from 'bun:test'
import {
  DASHBOARD_ONBOARDING_VERSION,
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
    const [welcome, finish] = dashboardOnboardingSteps()
    const enabled = { id: 'enabled', title: 'Enabled add-on', when: () => true }
    const disabled = { id: 'disabled', title: 'Disabled add-on', when: () => false }
    expect(dashboardOnboardingSteps([welcome!, disabled, enabled, finish!])).toEqual([welcome!, enabled, finish!])
  })
})
