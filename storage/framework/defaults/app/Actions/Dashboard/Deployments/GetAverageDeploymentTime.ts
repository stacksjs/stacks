import { Action } from '@stacksjs/actions/runtime'
import { db } from '@stacksjs/database/runtime'
import { dashboardOperationalError } from '../dashboard-response'

export default new Action({
  name: 'GetAverageDeploymentTime',
  description: 'Gets the average deployment time of your application.',
  method: 'GET',
  apiResponse: true,

  async handle() {
    try {
      const row = await db
        .selectFrom('deployments')
        .select(db.fn.avg('duration').as('avg_duration'))
        .whereNotNull('duration')
        .where('duration', '>=', 0)
        .executeTakeFirst() as { avg_duration?: number | string | null } | undefined

      const avg = row?.avg_duration
      const numeric = avg !== null && avg !== undefined && avg !== '' ? Number(avg) : Number.NaN
      return { average_seconds: Number.isFinite(numeric) && numeric >= 0 ? numeric : null }
    }
    catch (error) {
      return dashboardOperationalError(error, 'Average deployment time could not be loaded.', 'GetAverageDeploymentTime')
    }
  },
})
