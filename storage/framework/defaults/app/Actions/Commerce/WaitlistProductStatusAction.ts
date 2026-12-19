import { Action } from '@stacksjs/actions/runtime'
import { waitlists } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { waitlistReportRange } from './WaitlistReportRange'

export default new Action({
  name: 'WaitlistProduct Status Statistics',
  description: 'WaitlistProduct Status Statistics Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const range = waitlistReportRange(request)
    if (range instanceof Response)
      return range
    const { startDate, endDate } = range

    const conversionRates = await waitlists.products.fetchConversionRates(startDate, endDate)
    const { statusBreakdown } = conversionRates
    const totalCount = Object.values(statusBreakdown).reduce((sum, entry) => sum + Number(entry.count), 0)

    return response.json({
      totalCount,
      statusCounts: {
        waiting: Number(statusBreakdown.waiting?.count ?? 0),
        notified: Number(statusBreakdown.notified?.count ?? 0),
        purchased: Number(statusBreakdown.purchased?.count ?? 0),
        cancelled: Number(statusBreakdown.cancelled?.count ?? 0),
      },
      conversionRates,
    })
  },
})
