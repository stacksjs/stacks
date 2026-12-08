import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { dashboardOperationalError } from '../Dashboard/dashboard-response'
import { readErrorTimeline } from './error-provider'

export default new Action({
  name: 'Error Timeline',
  description: 'Fetch error timeline (hourly counts for last 24 hours)',
  method: 'GET',
  async handle() {
    try {
      return response.json(await readErrorTimeline())
    }
    catch (error) {
      return dashboardOperationalError(error, 'Error timeline could not be loaded.', 'ErrorTimelineAction')
    }
  },
})
