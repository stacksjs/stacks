import { Action } from '@stacksjs/actions/runtime'
import { readDashboardOnboardingApp } from './onboarding-app'

export default new Action({
  name: 'DashboardOnboardingAppAction',
  description: 'Show the enabled features and service setup for the dashboard’s Your app step.',
  method: 'GET',
  apiResponse: true,

  async handle() {
    return Response.json(await readDashboardOnboardingApp(), { headers: { 'Cache-Control': 'no-store' } })
  },
})
