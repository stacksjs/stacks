import { dashboardOnboardingResult } from '../../../../defaults/views/dashboard/composables/dashboard-onboarding'

/** Prepare an established dashboard for tests that exercise features after onboarding. */
export async function finishFixtureOnboarding(origin: string): Promise<void> {
  const endpoint = `${origin}/api/dashboard/preferences`
  const initial = await fetch(endpoint)
  if (!initial.ok) throw new Error(`Read dashboard preferences: HTTP ${initial.status}`)
  const { scope } = await initial.json()
  const csrf = initial.headers.getSetCookie().find(cookie => cookie.startsWith('X-CSRF-Token='))?.split(';')[0]
  if (!csrf) throw new Error('Dashboard fixture did not receive a CSRF cookie')
  const response = await fetch(endpoint, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: csrf, 'X-CSRF-Token': decodeURIComponent(csrf.slice('X-CSRF-Token='.length)) },
    body: JSON.stringify({
      scope,
      preferences: { onboarding: dashboardOnboardingResult('completed', '2026-01-01T00:00:00.000Z') },
    }),
  })
  if (!response.ok)
    throw new Error(`Set dashboard fixture preferences: HTTP ${response.status} ${await response.text()}`)
}
