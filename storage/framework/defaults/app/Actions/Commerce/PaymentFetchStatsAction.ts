import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { payments } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { positiveIdOrNull } from '@stacksjs/validation/input'

export default new Action({
  name: 'Payment Statistics',
  description: 'Fetch payment statistics for a given time period',
  method: 'GET',

  async handle(request?: RequestInstance) {
    const days = positiveIdOrNull(request?.get('days', 30) ?? 30)
    if (days === null || days > 365)
      return response.json({ message: 'Days must be a whole number from 1 to 365.' }, 422)

    const stats = await payments.fetchPaymentStats(days)

    return response.json({
      transactions: {
        count: stats.total_transactions,
        comparison: stats.comparison.transactions,
      },
      success_rate: {
        percentage: stats.successful_rate,
      },
      revenue: {
        total: stats.total_revenue,
        comparison: stats.comparison.revenue,
      },
      average_transaction: {
        amount: stats.average_transaction,
        comparison: stats.comparison.average,
      },
    })
  },
})
