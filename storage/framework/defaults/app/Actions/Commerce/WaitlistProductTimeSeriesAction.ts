import { Action } from '@stacksjs/actions/runtime'
import { waitlists } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'WaitlistProduct Time Series',
  description: 'WaitlistProduct Time Series Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const rawEnd = request.get('endDate') ?? request.getParam('endDate')
    const rawStart = request.get('startDate') ?? request.getParam('startDate')
    const endDate = rawEnd ? new Date(String(rawEnd)) : new Date()
    const startDate = rawStart ? new Date(String(rawStart)) : new Date(endDate.getTime() - 30 * 24 * 60 * 60 * 1000)

    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()))
      return response.json({ message: 'startDate and endDate must be valid dates.' }, 422)
    if (startDate.getTime() > endDate.getTime())
      return response.json({ message: 'startDate must be on or before endDate.' }, 422)

    const timeSeriesData = await waitlists.products.fetchCountByDateGrouped(startDate, endDate)

    return response.json({
      data: timeSeriesData,
      // Add some metadata that might be useful for the graph
      totalDays: timeSeriesData.length,
      totalWaitlists: timeSeriesData.reduce((sum, { count }) => sum + count, 0),
      averageWaitlistsPerDay: timeSeriesData.length > 0
        ? timeSeriesData.reduce((sum, { count }) => sum + count, 0) / timeSeriesData.length
        : 0,
    })
  },
})
