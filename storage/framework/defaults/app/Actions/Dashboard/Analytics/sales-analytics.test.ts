import { describe, expect, test } from 'bun:test'
import { buildSalesAnalytics, salesProductRow } from './sales-analytics'

const now = new Date('2026-07-29T12:00:00.000Z')

describe('sales analytics', () => {
  test('keeps currencies separate and uses recorded payment methods', () => {
    const result = buildSalesAnalytics(
      [
        { id: '1', status: 'DELIVERED', totalAmount: 120, currency: 'USD', createdAt: '2026-07-29T10:00:00.000Z' },
        { id: '2', status: 'CANCELED', totalAmount: 50, currency: 'USD', createdAt: '2026-07-29T10:30:00.000Z' },
        { id: '3', status: 'DELIVERED', totalAmount: 80, currency: 'EUR', createdAt: '2026-07-29T11:00:00.000Z' },
      ],
      [
        { method: 'creditCard', status: 'completed', amount: 120, refundAmount: 0, currency: 'USD', createdAt: '2026-07-29T10:00:00.000Z' },
        { method: 'paypal', status: 'refunded', amount: 50, refundAmount: 0, currency: 'USD', createdAt: '2026-07-29T10:30:00.000Z' },
        { method: 'creditCard', status: 'completed', amount: 80, refundAmount: 0, currency: 'EUR', createdAt: '2026-07-29T11:00:00.000Z' },
      ],
      [],
      [],
      [],
      'day',
      now,
    )

    expect(result.currencyTotals).toEqual([
      { currency: 'USD', orders: 2, gross: 170, cancelled: 50, net: 120, average: 85 },
      { currency: 'EUR', orders: 1, gross: 80, cancelled: 0, net: 80, average: 80 },
    ])
    expect(result.paymentMethods.map(method => method.id)).toEqual(['creditCard:EUR', 'creditCard:USD', 'paypal:USD'])
    expect(result.paymentMethods.map(method => `${method.method}:${method.currency}`)).toEqual(['Credit Card:EUR', 'Credit Card:USD', 'Paypal:USD'])
    expect(result.paymentMethods.find(method => method.method === 'Paypal')?.refunds).toBe(50)
  })

  test('aggregates recorded order items by product and category', () => {
    const result = buildSalesAnalytics(
      [{ id: '1', status: 'DELIVERED', totalAmount: 75, currency: 'USD', createdAt: '2026-07-29T10:00:00.000Z' }],
      [],
      [
        { orderId: '1', productId: '10', quantity: 2, price: 25 },
        { orderId: '1', productId: '10', quantity: 1, price: 25 },
      ],
      [{ id: '10', name: 'Native Kit', categoryId: '4' }],
      [{ id: '4', name: 'Tools' }],
      'month',
      now,
    )

    expect(result.topProducts).toEqual([{
      id: '10:USD',
      productId: '10',
      name: 'Native Kit',
      categoryId: '4',
      quantity: 3,
      revenue: 75,
      currency: 'USD',
    }])
    expect(result.categories).toEqual([{
      id: '4:USD',
      categoryId: '4',
      name: 'Tools',
      quantity: 3,
      revenue: 75,
      currency: 'USD',
    }])
  })

  test('averages integer minor units to a whole minor unit (stacksjs/stacks#2851)', () => {
    const result = buildSalesAnalytics(
      [
        { id: '1', status: 'DELIVERED', totalAmount: 1999, currency: 'USD', createdAt: '2026-07-29T10:00:00.000Z' },
        { id: '2', status: 'DELIVERED', totalAmount: 1000, currency: 'USD', createdAt: '2026-07-29T10:30:00.000Z' },
      ],
      [],
      [],
      [],
      [],
      'day',
      now,
    )

    // 1499.5 cents would render as $15.00 anyway; the payload should not carry
    // an amount no column can hold.
    expect(result.currencyTotals[0]).toMatchObject({ gross: 2999, net: 2999, average: 1500 })
  })
})

test('reports product revenue with numeric category foreign keys and uncategorized items', () => {
  const products = [4, null].map((category, index) => {
    const values: Record<string, unknown> = { id: index + 1, name: 'Kit', category_id: category }
    return salesProductRow({ get: key => values[key] })
  })
  const result = buildSalesAnalytics(
    [{ id: '1', status: 'DELIVERED', totalAmount: 75, currency: 'USD', createdAt: now.toISOString() }],
    [],
    [
      { orderId: '1', productId: '1', quantity: 2, price: 25 },
      { orderId: '1', productId: '2', quantity: 1, price: 25 },
    ],
    products,
    [{ id: '4', name: 'Tools' }],
    'day',
    now,
  )
  expect(result.categories.map(row => [row.name, row.revenue])).toEqual([['Tools', 50], ['Uncategorized', 25]])
})

test('keeps every day and currency in the selected sales period', () => {
  const orders = Array.from({ length: 16 }, (_, day) => ['USD', 'EUR'].map(currency => ({
    id: String(day) + currency,
    status: 'DELIVERED',
    totalAmount: 100,
    currency,
    createdAt: new Date(now.getTime() - day * 86_400_000).toISOString(),
  }))).flat()
  const report = buildSalesAnalytics(orders, [], [], [], [], 'month', now)
  expect(report.dailyOrders).toHaveLength(32)
  expect(report.dailyOrders.at(-1)?.date).toBe('2026-07-14')
})
