import { Action } from '@stacksjs/actions/runtime'
import { waitlists } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'WaitlistProduct Quantity Distribution',
  description: 'WaitlistProduct Quantity Distribution Action',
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

    const quantityDistribution = await waitlists.products.fetchCountByAllQuantities(startDate, endDate)

    // Transform the data into a format suitable for the graph
    const data = Object.entries(quantityDistribution).map(([quantity, count]) => ({
      quantity: Number(quantity),
      count,
    }))

    // Sort by quantity for consistent x-axis ordering
    data.sort((a, b) => a.quantity - b.quantity)

    const quantities = data.map(d => d.quantity)
    return response.json({
      data,
      // Add some metadata that might be useful for the graph
      totalOrders: Object.values(quantityDistribution).reduce((sum, count) => sum + count, 0),
      minQuantity: quantities.length > 0 ? Math.min(...quantities) : 0,
      maxQuantity: quantities.length > 0 ? Math.max(...quantities) : 0,
    })
  },
})
