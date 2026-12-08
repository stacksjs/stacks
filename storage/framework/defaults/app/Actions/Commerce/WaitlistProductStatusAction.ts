import { Action } from '@stacksjs/actions/runtime'
import { waitlists } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'WaitlistProduct Status Statistics',
  description: 'WaitlistProduct Status Statistics Action',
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

    const [
      totalCount,
      waitingCount,
      notifiedCount,
      purchasedCount,
      conversionRates,
    ] = await Promise.all([
      waitlists.products.fetchCountBetweenDates(startDate, endDate),
      waitlists.products.fetchCountByStatus('waiting', startDate, endDate),
      waitlists.products.fetchCountByStatus('notified', startDate, endDate),
      waitlists.products.fetchCountByStatus('purchased', startDate, endDate),
      waitlists.products.fetchConversionRates(startDate, endDate),
    ])

    return response.json({
      totalCount,
      statusCounts: {
        waiting: waitingCount,
        notified: notifiedCount,
        purchased: purchasedCount,
      },
      conversionRates,
    })
  },
})
