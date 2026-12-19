import { Action } from '@stacksjs/actions/runtime'
import { waitlists } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { waitlistReportRange } from './WaitlistReportRange'

export default new Action({
  name: 'WaitlistProduct Analytics',
  description: 'WaitlistProduct Analytics Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const range = waitlistReportRange(request)
    if (range instanceof Response)
      return range
    const { startDate, endDate } = range

    const [
      countBySource,
      countByAllQuantities,
      conversionRates,
    ] = await Promise.all([
      waitlists.products.fetchCountBySource(startDate, endDate),
      waitlists.products.fetchCountByAllQuantities(startDate, endDate),
      waitlists.products.fetchConversionRates(startDate, endDate),
    ])

    return response.json({
      countBySource,
      countByAllQuantities,
      conversionRates,
    })
  },
})
