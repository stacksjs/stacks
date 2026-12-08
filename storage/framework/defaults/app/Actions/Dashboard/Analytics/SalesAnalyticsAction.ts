import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { sqlDateTime } from '@stacksjs/database/runtime'
import { Category, Order, OrderItem, Payment, Product } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { dashboardOperationalError } from '../dashboard-response'
import {
  analyticsCurrency,
  analyticsIdentifier,
  analyticsNumber,
  analyticsOptionalNumber,
  analyticsOptionalString,
  analyticsString,
  analyticsTimestamp,
} from './analytics-record'
import { normalizeAnalyticsRange } from './request-analytics'
import { buildSalesAnalytics } from './sales-analytics'

const RANGE_DAYS = {
  day: 1,
  week: 7,
  month: 30,
  year: 365,
} as const

function rangeCutoffSql(range: keyof typeof RANGE_DAYS, multiplier = 2): string {
  // Include 2x window + 1 day buffer for period-over-period comparisons and TZ skew.
  const ms = (RANGE_DAYS[range] * multiplier + 1) * 24 * 60 * 60 * 1000
  return sqlDateTime(new Date(Date.now() - ms))
}

export default new Action({
  name: 'SalesAnalyticsAction',
  description: 'Returns currency-safe sales analytics from orders, payments, order items, products, and categories.',
  method: 'GET',
  apiResponse: true,

  async handle(request: RequestInstance) {
    let range
    try {
      range = normalizeAnalyticsRange(request.get('range'))
    }
    catch (error) {
      return response.json({
        message: error instanceof Error ? error.message : 'The analytics query is invalid.',
      }, 422)
    }
    try {
      const cutoff = rangeCutoffSql(range, 2)
      const [orders, payments] = await Promise.all([
        Order.select(['id', 'status', 'total_amount', 'currency', 'created_at'])
          .where('created_at', '>=', cutoff)
          .orderByDesc('id')
          .limit(10_000)
          .get(),
        Payment.select(['id', 'method', 'status', 'amount', 'refund_amount', 'currency', 'created_at'])
          .where('created_at', '>=', cutoff)
          .orderByDesc('id')
          .limit(10_000)
          .get(),
      ])

      const orderIds = orders
        .map(order => order.get('id'))
        .filter((id): id is string | number => id !== null && id !== undefined)

      const MAX_ORDER_ITEMS = 50_000
      const orderItems: Array<any> = []
      for (let i = 0; i < orderIds.length && orderItems.length < MAX_ORDER_ITEMS; i += 500) {
        const remaining = MAX_ORDER_ITEMS - orderItems.length
        const chunk = await OrderItem.select(['id', 'order_id', 'product_id', 'quantity', 'price'])
          .whereIn('order_id', orderIds.slice(i, i + 500))
          .limit(Math.min(10_000, remaining))
          .get()
        orderItems.push(...chunk)
      }

      const productIds = Array.from(new Set(
        orderItems
          .map(item => item.get('product_id'))
          .filter((id): id is string | number => id !== null && id !== undefined),
      ))
      const products: Array<any> = []
      for (let i = 0; i < productIds.length; i += 500) {
        const chunk = await Product.select(['id', 'name', 'category_id'])
          .whereIn('id', productIds.slice(i, i + 500))
          .get()
        products.push(...chunk)
      }

      const categoryIds = Array.from(new Set(
        products
          .map(product => product.get('category_id'))
          .filter((id): id is string | number => id !== null && id !== undefined),
      ))
      const categories: Array<any> = []
      for (let i = 0; i < categoryIds.length; i += 500) {
        const chunk = await Category.select(['id', 'name'])
          .whereIn('id', categoryIds.slice(i, i + 500))
          .get()
        categories.push(...chunk)
      }

      return buildSalesAnalytics(
        orders.map((order) => {
          const id = analyticsIdentifier(order.get('id'), 'Order')
          const source = `Order ${id}`
          return {
            id,
            status: analyticsString(order.get('status'), source, 'status'),
            totalAmount: analyticsNumber(order.get('total_amount'), source, 'total_amount', { min: 0 }),
            currency: analyticsCurrency(order.get('currency'), source),
            createdAt: analyticsTimestamp(order.get('created_at'), source),
          }
        }),
        payments.map((payment) => {
          const id = analyticsIdentifier(payment.get('id'), 'Payment')
          const source = `Payment ${id}`
          return {
            method: analyticsString(payment.get('method'), source, 'method'),
            status: analyticsString(payment.get('status'), source, 'status'),
            amount: analyticsNumber(payment.get('amount'), source, 'amount', { min: 0 }),
            refundAmount: analyticsOptionalNumber(payment.get('refund_amount'), source, 'refund_amount', { min: 0 }) ?? 0,
            currency: analyticsCurrency(payment.get('currency'), source),
            createdAt: analyticsTimestamp(payment.get('created_at'), source),
          }
        }),
        orderItems.map((item) => {
          const id = analyticsIdentifier(item.get('id'), 'OrderItem')
          const source = `OrderItem ${id}`
          return {
            orderId: analyticsIdentifier(item.get('order_id'), source, 'order_id'),
            productId: analyticsIdentifier(item.get('product_id'), source, 'product_id'),
            quantity: analyticsNumber(item.get('quantity'), source, 'quantity', { min: 1, integer: true }),
            price: analyticsNumber(item.get('price'), source, 'price', { min: 0 }),
          }
        }),
        products.map((product) => {
          const id = analyticsIdentifier(product.get('id'), 'Product')
          const source = `Product ${id}`
          return {
            id,
            name: analyticsString(product.get('name'), source, 'name'),
            categoryId: analyticsOptionalString(product.get('category_id'), source, 'category_id'),
          }
        }),
        categories.map((category) => {
          const id = analyticsIdentifier(category.get('id'), 'Category')
          return {
            id,
            name: analyticsString(category.get('name'), `Category ${id}`, 'name'),
          }
        }),
        range,
      )
    }
    catch (error) {
      return dashboardOperationalError(error, 'Sales analytics records could not be read.', 'SalesAnalyticsAction')
    }
  },
})
