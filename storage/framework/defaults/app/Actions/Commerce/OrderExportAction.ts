import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { minorToInput } from '@stacksjs/commerce/money'
import { response } from '@stacksjs/router'
import { ordersCsv, parseOrderListQuery, readOrdersForExport } from '../Dashboard/Commerce/commerce-order-list'
import { dashboardOperationalError } from '../Dashboard/dashboard-response'

export default new Action({
  name: 'Order Export',
  description: 'Exports matching orders as formula-safe CSV.',
  method: 'GET',
  apiResponse: false,
  async handle(request: RequestInstance) {
    const query = parseOrderListQuery(key => request?.get?.<unknown>(key, '') ?? '')
    if ('error' in query)
      return response.json({ message: query.error }, 422)

    try {
      const csv = ordersCsv(await readOrdersForExport(query), minorToInput)
      const day = new Date().toISOString().slice(0, 10)
      return new Response(csv, {
        status: 200,
        headers: {
          'Cache-Control': 'private, no-store',
          'Content-Disposition': `attachment; filename="orders-${day}.csv"`,
          'Content-Type': 'text/csv; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Orders could not be exported.', 'OrderExportAction')
    }
  },
})
