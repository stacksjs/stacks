import { Action } from '@stacksjs/actions/runtime'
import { waitlists } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { waitlistReportRange } from './WaitlistReportRange'

export default new Action({
  name: 'WaitlistProduct Time Series',
  description: 'WaitlistProduct Time Series Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const range = waitlistReportRange(request)
    if (range instanceof Response)
      return range
    const { startDate, endDate } = range

    const rows = await waitlists.products.fetchCountByDateGrouped(startDate, endDate)
    // SQL timestamps with a space can arrive as separate groups for the same day.
    const daily = new Map<string, number>()
    for (const row of rows) {
      const date = row.date.slice(0, 10)
      daily.set(date, (daily.get(date) ?? 0) + Number(row.count))
    }
    const timeSeriesData = Array.from(daily, ([date, count]) => ({ date, count }))
    const totalWaitlists = timeSeriesData.reduce((sum, { count }) => sum + count, 0)

    return response.json({
      data: timeSeriesData,
      totalDays: timeSeriesData.length,
      totalWaitlists,
      averageWaitlistsPerDay: timeSeriesData.length ? totalWaitlists / timeSeriesData.length : 0,
    })
  },
})
