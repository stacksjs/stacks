import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { readMailSettings } from './mail-settings'

export default new Action({
  name: 'MailSettingsGetAction',
  description: 'Returns mail settings without exposing stored credentials.',
  method: 'GET',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    try {
      return Response.json(
        { settings: await readMailSettings() },
        { headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } },
      )
    }
    catch (error) {
      return dashboardOperationalError(error, 'Mail settings could not be loaded.', 'MailSettingsGetAction')
    }
  },
})
