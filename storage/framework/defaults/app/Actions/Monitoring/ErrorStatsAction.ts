import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { dashboardOperationalError } from '../Dashboard/dashboard-response'
import { readErrorStats } from './error-provider'

export default new Action({
  name: 'Error Stats',
  description: 'Fetch error statistics',
  method: 'GET',
  async handle() {
    try {
      return response.json(await readErrorStats())
    }
    catch (error) {
      return dashboardOperationalError(error, 'Error statistics could not be loaded.', 'ErrorStatsAction')
    }
  },
})
