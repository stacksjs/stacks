import { Action } from '@stacksjs/actions/runtime'
import { db } from '@stacksjs/database/runtime'
import { dashboardOperationalError } from '../dashboard-response'

export default new Action({
  name: 'GetAverageReleaseTime',
  description: 'Gets the average release time of your library.',
  apiResponse: true,

  async handle() {
    try {
      const row = await db
        .selectFrom('releases')
        .select([
          db.fn.count('created_at').as('total_count'),
          db.fn.min('created_at').as('first_at'),
          db.fn.max('created_at').as('last_at'),
        ])
        .whereNotNull('created_at')
        .executeTakeFirst() as { total_count?: number | string, first_at?: string | null, last_at?: string | null } | undefined

      const count = Number(row?.total_count ?? 0)
      if (!Number.isFinite(count) || count < 2 || !row?.first_at || !row?.last_at)
        return { averageSeconds: null, intervals: 0 }

      const firstMs = new Date(row.first_at).getTime()
      const lastMs = new Date(row.last_at).getTime()
      if (!Number.isFinite(firstMs) || !Number.isFinite(lastMs) || lastMs < firstMs)
        return { averageSeconds: null, intervals: 0 }

      return {
        averageSeconds: Math.round((lastMs - firstMs) / (count - 1) / 1000),
        intervals: count - 1,
      }
    }
    catch (error) {
      return dashboardOperationalError(error, 'Average release time could not be loaded.', 'GetAverageReleaseTime')
    }
  },
})
