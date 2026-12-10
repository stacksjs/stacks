import type { OnboardingPreferences } from './dashboard-preferences'

export const DASHBOARD_ONBOARDING_PATH = '/onboarding'
export const DASHBOARD_ONBOARDING_VERSION = 1

export interface DashboardOnboardingStep {
  id: string
  title: string
  when?: () => boolean
}

export const DASHBOARD_ONBOARDING_STEPS: readonly DashboardOnboardingStep[] = [
  { id: 'welcome', title: 'Welcome' },
  { id: 'theme', title: 'Theme' },
  { id: 'your-app', title: 'Your app' },
  { id: 'finish', title: 'Finish' },
]

export type DashboardOnboardingDevices = { mode: 'local' } | { mode: 'deployed', url: string, qr: string }

export function dashboardDeviceStep(devices: DashboardOnboardingDevices | null): DashboardOnboardingStep {
  return { id: 'devices', title: 'Devices', when: () => devices !== null }
}

export function dashboardOnboardingSteps(steps = DASHBOARD_ONBOARDING_STEPS): readonly DashboardOnboardingStep[] {
  return steps.filter(step => step.when?.() ?? true)
}

export function needsDashboardOnboarding(preferences: OnboardingPreferences | undefined): boolean {
  return !preferences || preferences.version < DASHBOARD_ONBOARDING_VERSION || (!preferences.completedAt && !preferences.skippedAt)
}

export function dashboardOnboardingResult(outcome: 'completed' | 'skipped', timestamp = new Date().toISOString()): OnboardingPreferences {
  return {
    version: DASHBOARD_ONBOARDING_VERSION,
    completedAt: outcome === 'completed' ? timestamp : null,
    skippedAt: outcome === 'skipped' ? timestamp : null,
  }
}
