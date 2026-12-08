import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { Customer, Order, OrderItem, Product } from '@stacksjs/orm'
import { dashboardOperationalError } from '../dashboard-response'
import {
  buildCommerceDashboard,
  commerceDashboardQueryStart,
  normalizeCommerceDashboardCustomer,
  normalizeCommerceDashboardOrder,
  normalizeCommerceDashboardOrderItem,
  normalizeCommerceDashboardProduct,
  normalizeCommerceDashboardRange,
} from './commerce-dashboard'

const MAX_OVERVIEW_ORDERS = 5_000
const WHERE_IN_CHUNK_SIZE = 400

async function whereInChunked<T>(
  ids: number[],
  fetchChunk: (chunk: number[]) => Promise<T[]> | T[],
): Promise<T[]> {
  if (!ids.length)
    return []
  const results: T[] = []
  for (let i = 0; i < ids.length; i += WHERE_IN_CHUNK_SIZE) {
    const chunk = await fetchChunk(ids.slice(i, i + WHERE_IN_CHUNK_SIZE))
    results.push(...chunk)
  }
  return results
}

function sqlTimestamp(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ')
}

export default new Action({
  name: 'CommerceDashboard',
  description: 'Returns range-aware commerce metrics, charts, recent orders, and top products from application models.',
  method: 'GET',
  apiResponse: true,

  async handle(request: RequestInstance) {
    try {
      const range = normalizeCommerceDashboardRange(request.get('range'))
      const now = new Date()
      const queryStart = commerceDashboardQueryStart(range, now)
      const orders = queryStart
        ? await Order.where('created_at', '>=', sqlTimestamp(queryStart)).orderByDesc('id').limit(MAX_OVERVIEW_ORDERS).get()
        : await Order.orderByDesc('id').limit(MAX_OVERVIEW_ORDERS).get()
      const orderRows = orders.map(normalizeCommerceDashboardOrder)
      const orderIds = [...new Set(orderRows.map(order => order.id))]
      const customerIds = [...new Set(orderRows
        .map(order => order.customerId)
        .filter(Boolean))]

      // The normalizers hand back identifiers as strings (a record may key on
      // a uuid), but these columns are numeric, so they go back to numbers at
      // the query boundary - the same conversion CommerceOrdersAction does.
      const numericOrderIds = orderIds.map(Number).filter(Number.isSafeInteger)
      const numericCustomerIds = customerIds.map(Number).filter(Number.isSafeInteger)

      const orderItems = await whereInChunked(numericOrderIds, chunk => OrderItem.whereIn('order_id', chunk).get())
      const orderItemRows = orderItems.map(normalizeCommerceDashboardOrderItem)
      const productIds = [...new Set(orderItemRows.map(item => item.productId))]
      const numericProductIds = productIds.map(Number).filter(Number.isSafeInteger)

      const [products, customers] = await Promise.all([
        whereInChunked(numericProductIds, chunk => Product.whereIn('id', chunk).get()),
        whereInChunked(numericCustomerIds, chunk => Customer.whereIn('id', chunk).get()),
      ])

      return buildCommerceDashboard(
        orderRows,
        orderItemRows,
        products.map(normalizeCommerceDashboardProduct),
        customers.map(normalizeCommerceDashboardCustomer),
        range,
        now,
      )
    }
    catch (error) {
      return dashboardOperationalError(error, 'Commerce overview records could not be read.', 'CommerceDashboardAction')
    }
  },
})
