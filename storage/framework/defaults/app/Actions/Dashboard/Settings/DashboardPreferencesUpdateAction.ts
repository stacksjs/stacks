import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { InvalidDashboardPreference, parseDashboardPreferences } from '../../../../views/dashboard/composables/dashboard-preferences'
import { dashboardOperationalError } from '../dashboard-response'
import { dashboardPreferenceScope, dashboardPreferenceViewer, patchDashboardPreferences } from './dashboard-preferences-store'

export default new Action({
  name: 'DashboardPreferencesUpdateAction',
  method: 'PATCH',
  apiResponse: true,
  description: 'Saves preference groups for the current dashboard viewer.',
  async handle(request: RequestInstance) {
    const viewer = await dashboardPreferenceViewer(request)
    if (viewer === undefined) return response.json({ message: 'Sign in to save your dashboard preferences.' }, 401)
    try {
      const rawBody = request.jsonBody
      if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody))
        throw new InvalidDashboardPreference('scope', 'Enter the scope from the current dashboard preference response.')
      const body = rawBody as { scope?: unknown, preferences?: unknown, initialize?: unknown }
      if (typeof body.scope !== 'string')
        throw new InvalidDashboardPreference('scope', 'Enter the scope from the current dashboard preference response.')
      if (body.scope !== dashboardPreferenceScope(viewer))
        return response.json({ message: 'The dashboard viewer changed. Reload preferences before saving.' }, 409)
      if (Object.keys(body).some(key => !['scope', 'preferences', 'initialize'].includes(key)))
        throw new InvalidDashboardPreference('preferences', 'Only preference groups can be changed.')
      if (body.initialize !== undefined && typeof body.initialize !== 'boolean')
        throw new InvalidDashboardPreference('initialize', 'Enter true or false.')
      const preferences = parseDashboardPreferences(body.preferences)
      if (!Object.keys(preferences).length)
        throw new InvalidDashboardPreference('preferences', 'Enter at least one preference group.')
      return response.json(await patchDashboardPreferences(viewer, preferences, body.initialize), { headers: { 'Cache-Control': 'private, no-store' } })
    }
    catch (error) {
      if (error instanceof InvalidDashboardPreference)
        return response.json({ message: 'Check your dashboard preferences.', errors: { [error.field]: [error.message] } }, 422)
      return dashboardOperationalError(error, 'Dashboard preferences could not be saved.', 'DashboardPreferencesUpdateAction', 503)
    }
  },
})
