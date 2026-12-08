import { Action } from '@stacksjs/actions/runtime'
import { waitlists } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'WaitlistProduct Analytics',
  description: 'WaitlistProduct Analytics Action',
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
