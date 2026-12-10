import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { dashboardOperationalError } from '../dashboard-response'
import { dashboardPreferenceViewer, readDashboardPreferences } from './dashboard-preferences-store'

export default new Action({
  name: 'DashboardPreferencesShowAction',
  method: 'GET',
  apiResponse: true,
  description: 'Reads the current dashboard viewer’s appearance, themes and onboarding preferences.',
  async handle(request: RequestInstance) {
    const viewer = await dashboardPreferenceViewer(request)
    if (viewer === undefined) return response.json({ message: 'Sign in to view your dashboard preferences.' }, 401)
    try {
      return response.json(await readDashboardPreferences(viewer), { headers: { 'Cache-Control': 'private, no-store' } })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Dashboard preferences could not be loaded.', 'DashboardPreferencesShowAction', 503)
    }
  },
})
