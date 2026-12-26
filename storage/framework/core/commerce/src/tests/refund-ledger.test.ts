import type { PaymentEvent } from '@stacksjs/payments'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { db } from '@stacksjs/database'
import { migrateFrameworkFeatureTables } from '@stacksjs/database/runtime'
import { formatDate } from '@stacksjs/orm'
import { placeOrder } from '../orders/place-order'
import { PaymentProviderError } from '@stacksjs/payments'
import { RefundIncompleteError, refundOrder, RefundUnconfirmedError, resolveRefund, retryUnconfirmedRefunds } from '../orders/refund'
import { resetRefundLedgerSupport } from '../orders/refund-ledger'
import { applyAllUnmatchedPaymentEvents } from '../orders/unmatched-events'
import { handleCommercePaymentEvent } from '../orders/webhook'
import { store as storePayment } from '../payments/store'
import { recordRefund } from '../payments/update'
import { refreshDatabase } from './setup'

/**
 * Payments, refunds and webhooks against one another, with the tables
 * `buddy migrate` provisions: each refund is counted once whoever reports it,
 * a declined card can be followed by one that works, and an event that beats
 * its payment to the database is not lost.
 */

const TABLES = ['refunds', 'unmatched_payment_events'] as const

beforeAll(async () => {
  // A copy from before the ledger columns, which migrate brings up to date.
  await db.unsafe('DROP TABLE IF EXISTS refunds').execute()
  await db.unsafe(`CREATE TABLE refunds (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL, payment_id INTEGER, amount INTEGER NOT NULL, cash_amount INTEGER NOT NULL DEFAULT 0, credit_amount INTEGER NOT NULL DEFAULT 0, tax_amount INTEGER NOT NULL DEFAULT 0, reason TEXT, provider_refund_id VARCHAR(255), idempotency_key VARCHAR(255), status VARCHAR(32) NOT NULL DEFAULT 'succeeded', created_at TEXT, updated_at TEXT, UNIQUE (idempotency_key))`).execute()
  expect(await migrateFrameworkFeatureTables({ tables: TABLES, driver: 'sqlite' })).toMatchObject({ success: true, tables: [...TABLES] })
  resetRefundLedgerSupport()
})

afterAll(async () => {
  // The other suites in this process expect the schema they started with.
  for (const table of TABLES)
    await db.unsafe(`DROP TABLE ${table}`).execute()
  resetRefundLedgerSupport()
})

beforeEach(async () => {
  await refreshDatabase()
  for (const table of TABLES)
    await db.unsafe(`DELETE FROM ${table}`).execute()
})

let events = 0
function event(type: PaymentEvent['type'], reference: string, overrides: Partial<PaymentEvent> = {}): PaymentEvent {
  return { provider: 'adyen', id: `evt_${++events}`, type, providerType: 'test', reference, merchantReference: null, amount: null, reason: null, raw: { shopper: 'secret' }, ...overrides }
}
const refused = () => new PaymentProviderError('adyen', 422, 'No such charge')
const usd = (amount: number) => ({ amount, currency: 'usd' })

async function insert(table: string, values: Record<string, unknown>): Promise<number> {
  await db.insertInto(table as any).values({ created_at: formatDate(new Date()), ...values } as any).execute()
  return Number((await db.selectFrom(table as any).select(['id']).orderBy('id', 'desc').limit(1).executeTakeFirst() as any).id)
}
const row = async (table: string, id: number): Promise<any> => await db.selectFrom(table as any).where('id', '=', id).selectAll().executeTakeFirst()

async function seed(options: { status?: string, paymentStatus?: string, amount?: number, stock?: number, quantity?: number, reference?: string } = {}) {
  const product = await insert('products', { name: 'Lamp', slug: `lamp-${++events}`, price: 2500, preparation_time: 1, inventory_count: options.stock ?? 8 })
  const order = await insert('orders', { status: options.status ?? 'PROCESSING', order_type: 'delivery', total_amount: options.amount ?? 5000 })
  await insert('order_items', { order_id: order, product_id: product, quantity: options.quantity ?? 2, price: 2500 })
  const payment = await insert('payments', { order_id: order, transaction_id: options.reference ?? 'psp_1', amount: options.amount ?? 5000, method: 'creditCard', status: options.paymentStatus ?? 'succeeded' })
  return { product, order, payment }
}
async function state(s: { product: number, order: number, payment: number }) {
  const [order, payment, product] = [await row('orders', s.order), await row('payments', s.payment), await row('products', s.product)]
  return { order: order.status, payment: payment.status, refunded: Number(payment.refund_amount ?? 0), stock: Number(product.inventory_count) }
}

describe('a payment that fails and then goes through', () => {
  it('opens the order again and takes its stock back', async () => {
    const s = await seed({ status: 'PENDING', paymentStatus: 'pending' })
    await handleCommercePaymentEvent(event('payment.failed', 'psp_1', { reason: 'Refused' }))
    expect(await state(s)).toMatchObject({ order: 'CANCELLED', payment: 'failed', stock: 10 })

    await handleCommercePaymentEvent(event('payment.succeeded', 'psp_1'))
    expect(await state(s)).toMatchObject({ order: 'PROCESSING', payment: 'succeeded', stock: 8 })
    expect((await row('payments', s.payment)).failure_reason).toBeNull()
  })

  it('leaves the order cancelled, with the payment recorded, when the stock is gone', async () => {
    const s = await seed({ status: 'PENDING', paymentStatus: 'pending' })
    const other = await insert('products', { name: 'Shade', slug: 'shade', price: 100, preparation_time: 1, inventory_count: 5 })
    await insert('order_items', { order_id: s.order, product_id: other, quantity: 1, price: 100 })
    await handleCommercePaymentEvent(event('payment.failed', 'psp_1'))
    await db.updateTable('products').set({ inventory_count: 0 }).where('id', '=', other).execute()
    await handleCommercePaymentEvent(event('payment.succeeded', 'psp_1'))
    // Nothing half taken: the lamps it could have had are still on the shelf.
    expect(await state(s)).toMatchObject({ order: 'CANCELLED', payment: 'succeeded', stock: 10 })
  })

  it('does not reopen an order someone cancelled before it was paid', async () => {
    const s = await seed({ status: 'CANCELLED', paymentStatus: 'pending' })
    await handleCommercePaymentEvent(event('payment.succeeded', 'psp_1'))
    expect(await state(s)).toMatchObject({ order: 'CANCELLED', payment: 'succeeded', stock: 8 })
  })

  it('ignores a failure or success that arrives after the outcome', async () => {
    const paid = await seed()
    await handleCommercePaymentEvent(event('payment.failed', 'psp_1'))
    expect(await state(paid)).toMatchObject({ order: 'PROCESSING', payment: 'succeeded' })

    const refunded = await seed({ status: 'REFUNDED', paymentStatus: 'refunded', reference: 'psp_2' })
    await handleCommercePaymentEvent(event('payment.succeeded', 'psp_2'))
    expect(await state(refunded)).toMatchObject({ order: 'REFUNDED', payment: 'refunded' })
  })
})

describe('refundOrder and the provider\'s webhook', () => {
  const pending = (refundId: string) => async () => ({ refundId, status: 'pending' })

  it('counts a refund once, and settles it when the provider confirms', async () => {
    const s = await seed()
    const result = await refundOrder({ orderId: s.order, amountCents: 2500, refundPayment: pending('rf_1') })
    expect(result).toMatchObject({ pending: true, orderStatus: 'PROCESSING', paymentStatus: null, refundAmountCents: 2500, remainingRefundableCents: 2500 })
    expect(await state(s)).toMatchObject({ order: 'PROCESSING', payment: 'succeeded', refunded: 2500 })

    await handleCommercePaymentEvent(event('refund.succeeded', 'psp_1', { refundId: 'rf_1', amount: usd(2500) }))
    expect(await state(s)).toMatchObject({ order: 'PARTIALLY_REFUNDED', payment: 'partiallyRefunded', refunded: 2500, stock: 8 })
    // Another notification for it, under an id of its own.
    await handleCommercePaymentEvent(event('refund.succeeded', 'psp_1', { refundId: 'rf_1', amount: usd(2500) }))
    expect((await state(s)).refunded).toBe(2500)
  })

  it('counts it once when the webhook beats the gateway\'s own answer', async () => {
    const s = await seed()
    const result = await refundOrder({
      orderId: s.order,
      amountCents: 2000,
      refundPayment: async () => {
        await handleCommercePaymentEvent(event('refund.succeeded', 'psp_1', { refundId: 'rf_2', amount: usd(2000) }))
        return { refundId: 'rf_2', status: 'pending' }
      },
    })
    expect(result).toMatchObject({ pending: false, orderStatus: 'PARTIALLY_REFUNDED' })
    expect(await state(s)).toMatchObject({ payment: 'partiallyRefunded', refunded: 2000 })
  })

  it('makes the amount refundable again when the provider turns it down', async () => {
    const s = await seed({ status: 'DELIVERED' })
    await refundOrder({ orderId: s.order, idempotencyKey: 'k', refundPayment: pending('rf_3') })
    await handleCommercePaymentEvent(event('refund.failed', 'psp_1', { refundId: 'rf_3', amount: usd(5000), reason: 'Not enough balance' }))
    expect(await state(s)).toMatchObject({ order: 'DELIVERED', payment: 'succeeded', refunded: 0 })

    const again = await refundOrder({ orderId: s.order, idempotencyKey: 'k', refundPayment: async () => ({ refundId: 'rf_4', status: 'succeeded' }) })
    expect(again).toMatchObject({ orderStatus: 'REFUNDED', totalRefundedCents: 5000 })
  })

  it('takes a confirmed refund back when it bounces, returning the order to where it was', async () => {
    const s = await seed({ status: 'DELIVERED' })
    await refundOrder({ orderId: s.order, refundPayment: async () => ({ refundId: 're_1', status: 'succeeded' }) })
    expect(await state(s)).toMatchObject({ order: 'REFUNDED', payment: 'refunded' })
    await handleCommercePaymentEvent(event('refund.failed', 'psp_1', { provider: 'stripe', refundId: 're_1', amount: usd(5000) }))
    expect(await state(s)).toMatchObject({ order: 'DELIVERED', payment: 'succeeded', refunded: 0 })
  })

  it('ignores the failure of a refund it never recorded', async () => {
    const s = await seed()
    await handleCommercePaymentEvent(event('refund.failed', 'psp_1', { refundId: 'rf_unknown', amount: usd(500) }))
    expect(await state(s)).toMatchObject({ order: 'PROCESSING', payment: 'succeeded', refunded: 0 })
  })

  it('treats a refund the gateway answers as failed as not made', async () => {
    const s = await seed()
    await expect(refundOrder({ orderId: s.order, refundPayment: async () => ({ refundId: 're_2', status: 'canceled' }) })).rejects.toThrow('did not make the refund')
    expect(await state(s)).toMatchObject({ order: 'PROCESSING', payment: 'succeeded', refunded: 0 })
  })

  it('confirms a pending refund from a stated total', async () => {
    const s = await seed()
    await refundOrder({ orderId: s.order, refundPayment: pending('re_3') })
    await handleCommercePaymentEvent(event('refund.succeeded', 'psp_1', { provider: 'stripe', amount: usd(5000), refundedTotal: usd(5000) }))
    expect(await state(s)).toMatchObject({ order: 'REFUNDED', payment: 'refunded', refunded: 5000 })
  })

  it('answers a replayed key while the provider is still deciding', async () => {
    const s = await seed()
    let calls = 0
    const input = { orderId: s.order, amountCents: 1000, idempotencyKey: 'same', refundPayment: async () => ({ refundId: `rf_${++calls}`, status: 'pending' }) }
    await refundOrder(input)
    expect(await refundOrder(input)).toMatchObject({ pending: true, providerRefundId: 'rf_1', refundAmountCents: 1000 })
    expect(calls).toBe(1)
  })
})

describe('restocking', () => {
  it('puts each unit back once across refunds, wherever they were made', async () => {
    const s = await seed()
    expect((await refundOrder({ orderId: s.order, amountCents: 2500, restockItems: [{ productId: s.product, quantity: 1 }] })).restocked).toEqual([{ productId: s.product, quantity: 1 }])
    expect((await refundOrder({ orderId: s.order, amountCents: 1000, restockItems: true })).restocked).toEqual([{ productId: s.product, quantity: 1 }])
    expect((await refundOrder({ orderId: s.order, amountCents: 500, restockItems: true })).restocked).toEqual([])
    // The rest is refunded in the provider's dashboard, which restocks what is left: nothing.
    await handleCommercePaymentEvent(event('refund.succeeded', 'psp_1', { refundId: 'rf_9', amount: usd(1000) }))
    expect(await state(s)).toMatchObject({ order: 'REFUNDED', stock: 10 })
  })

  it('does not count what a refused refund would have put back', async () => {
    const s = await seed()
    await expect(refundOrder({ orderId: s.order, restockItems: true, refundPayment: async () => { throw refused() } })).rejects.toThrow('No such charge')
    await refundOrder({ orderId: s.order, restockItems: true })
    expect((await state(s)).stock).toBe(10)
  })
})

describe('a refund the gateway never answered for', () => {
  const timeout = async () => { throw new Error('socket hang up') }
  /** Move a refund into the past, as if its process had died that long ago. */
  const age = (minutes: number) => {
    const then = formatDate(new Date(Date.now() - minutes * 60_000))
    return db.updateTable('refunds' as any).set({ created_at: then, updated_at: then } as any).where('status', '=', 'pending').execute()
  }
  const refunds = async () => await db.selectFrom('refunds' as any).selectAll().orderBy('id', 'asc').execute() as any[]

  it('keeps its amount reserved, and a repeat under the same key settles it without a second refund', async () => {
    const s = await seed()
    const keys: string[] = []
    const lost = await refundOrder({ orderId: s.order, restockItems: true, refundPayment: async (c) => { keys.push(c.idempotencyKey); throw new Error('socket hang up') } }).catch(error => error)
    expect(lost).toBeInstanceOf(RefundUnconfirmedError)
    expect(lost.result).toMatchObject({ pending: true, remainingRefundableCents: 0 })
    expect(await state(s)).toMatchObject({ order: 'PROCESSING', payment: 'succeeded', refunded: 5000, stock: 10 })
    await expect(refundOrder({ orderId: s.order })).rejects.toThrow('no remaining refundable balance')

    const again = { orderId: s.order, restockItems: true, idempotencyKey: lost.idempotencyKey, refundPayment: async (c: { idempotencyKey: string }) => { keys.push(c.idempotencyKey); return { refundId: 're_1' } } }
    await expect(refundOrder(again)).rejects.toThrow('in progress')
    await age(5)
    expect(await refundOrder(again)).toMatchObject({ orderStatus: 'REFUNDED', refundAmountCents: 5000, providerRefundId: 're_1' })
    expect(await state(s)).toMatchObject({ order: 'REFUNDED', payment: 'refunded', refunded: 5000, stock: 10 })
    expect(new Set(keys).size).toBe(1)
    expect(keys).toHaveLength(2)
    expect(await refunds()).toHaveLength(1)
  })

  it('is found and repeated after its process died before asking, putting the stock back once', async () => {
    const s = await seed()
    const never = refundOrder({ orderId: s.order, restockItems: true, refundPayment: () => new Promise(() => {}) })
    void never
    while ((await refunds()).length === 0)
      await Bun.sleep(5)
    const ask = async () => ({ refundId: 're_2', status: 'succeeded' })
    expect(await retryUnconfirmedRefunds({ refundPayment: ask })).toMatchObject({ settled: [], unconfirmed: [] })

    await age(20)
    const id = Number((await refunds())[0].id)
    expect(await retryUnconfirmedRefunds({ refundPayment: timeout })).toMatchObject({ unconfirmed: [id] })
    await age(20)
    expect(await retryUnconfirmedRefunds({ refundPayment: ask })).toMatchObject({ settled: [id] })
    expect(await state(s)).toMatchObject({ order: 'REFUNDED', refunded: 5000, stock: 10 })
  })

  it('is settled by the webhook, stock included, when the request died', async () => {
    const s = await seed()
    void refundOrder({ orderId: s.order, restockItems: true, refundPayment: () => new Promise(() => {}) })
    while ((await refunds()).length === 0)
      await Bun.sleep(5)
    await handleCommercePaymentEvent(event('refund.succeeded', 'psp_1', { refundId: 'rf_1', amount: usd(5000) }))
    expect(await state(s)).toMatchObject({ order: 'REFUNDED', refunded: 5000, stock: 10 })
  })

  it('is left for a person once the gateway may have forgotten the key', async () => {
    const s = await seed()
    await refundOrder({ orderId: s.order, idempotencyKey: 'old', refundPayment: timeout }).catch(() => {})
    await age(25 * 60)
    const id = Number((await refunds())[0].id)
    expect(await retryUnconfirmedRefunds({ refundPayment: timeout })).toMatchObject({ tooOld: [id], settled: [] })
    await expect(refundOrder({ orderId: s.order, idempotencyKey: 'old', refundPayment: timeout })).rejects.toThrow('too old to repeat')

    expect(await resolveRefund(id, 'failed')).toBe(true)
    expect(await resolveRefund(id, 'failed')).toBe(false)
    expect(await state(s)).toMatchObject({ order: 'PROCESSING', refunded: 0 })
    expect(await refundOrder({ orderId: s.order })).toMatchObject({ orderStatus: 'REFUNDED' })
  })

  it('releases only the payments after the one without an answer', async () => {
    const s = await seed()
    const upsell = await insert('payments', { order_id: s.order, transaction_id: 'psp_upsell', amount: 1200, method: 'creditCard', status: 'succeeded' })
    await expect(refundOrder({ orderId: s.order, refundPayment: timeout })).rejects.toBeInstanceOf(RefundUnconfirmedError)
    expect((await state(s)).refunded).toBe(5000)
    expect(Number((await row('payments', upsell)).refund_amount)).toBe(0)
  })
})

describe('a refund recorded by hand', () => {
  it('is in the ledger, closes the order and gives its stock back', async () => {
    const s = await seed()
    expect(await recordRefund(s.payment, 2000)).toMatchObject({ status: 'partiallyRefunded' })
    expect(await state(s)).toMatchObject({ order: 'PROCESSING', refunded: 2000, stock: 8 })
    await recordRefund(s.payment, 3000)
    expect(await state(s)).toMatchObject({ order: 'REFUNDED', payment: 'refunded', refunded: 5000, stock: 10 })
    const rows = await db.selectFrom('refunds' as any).selectAll().orderBy('id', 'asc').execute()
    expect(rows.map((refund: any) => [Number(refund.amount), refund.status])).toEqual([[2000, 'succeeded'], [3000, 'succeeded']])
  })

  it('is recorded once however often it is sent', async () => {
    const s = await seed()
    await recordRefund(s.payment, 2000, { idempotencyKey: 'form-1' })
    await recordRefund(s.payment, 2000, { idempotencyKey: 'form-1' })
    expect((await state(s)).refunded).toBe(2000)
    await expect(recordRefund(s.payment, 100, { idempotencyKey: 'form-1' })).rejects.toThrow('belongs to another refund')
  })

  it('is not counted again when the provider reports it', async () => {
    const s = await seed()
    await recordRefund(s.payment, 1000)
    await handleCommercePaymentEvent(event('refund.succeeded', 'psp_1', { refundId: 'rf_1', amount: usd(1000) }))
    expect((await state(s)).refunded).toBe(1000)
    // The next one of the same size is another refund.
    await handleCommercePaymentEvent(event('refund.succeeded', 'psp_1', { refundId: 'rf_2', amount: usd(1000) }))
    expect((await state(s)).refunded).toBe(2000)
    await recordRefund(s.payment, 1000, { providerRefundId: 'rf_2' })
    expect((await state(s)).refunded).toBe(2000)
  })

  it('leaves a cancelled order cancelled, with its stock given back once', async () => {
    const s = await seed({ status: 'CANCELLED', stock: 10 })
    await recordRefund(s.payment, 5000)
    expect(await state(s)).toMatchObject({ order: 'CANCELLED', payment: 'refunded', refunded: 5000, stock: 10 })
  })
})

describe('an order paid in two payments', () => {
  async function withUpsell() {
    const s = await seed()
    const upsell = await insert('payments', { order_id: s.order, transaction_id: 'psp_upsell', amount: 1200, method: 'creditCard', status: 'succeeded' })
    await db.updateTable('orders').set({ total_amount: 6200 }).where('id', '=', s.order).execute()
    return { ...s, upsell }
  }

  it('refunds both in full, asking the gateway once for each', async () => {
    const s = await withUpsell()
    const seen: Array<[string | null, number]> = []
    const result = await refundOrder({ orderId: s.order, refundPayment: async (c) => { seen.push([c.transactionId, c.amountCents]); return { refundId: `re_${c.paymentId}` } } })
    expect(seen).toEqual([['psp_1', 5000], ['psp_upsell', 1200]])
    expect(result).toMatchObject({ isFullRefund: true, orderStatus: 'REFUNDED', refundAmountCents: 6200, remainingRefundableCents: 0 })
    expect(result.parts.map(part => part.amountCents)).toEqual([5000, 1200])
    expect((await row('payments', s.upsell)).status).toBe('refunded')
  })

  it('refunds one payment alone and leaves the order open', async () => {
    const s = await withUpsell()
    expect(await refundOrder({ orderId: s.order, paymentId: s.upsell })).toMatchObject({ paymentId: s.upsell, refundAmountCents: 1200, orderStatus: 'PARTIALLY_REFUNDED', remainingRefundableCents: 5000 })
    await expect(refundOrder({ orderId: s.order, paymentId: s.upsell, amountCents: 1 })).rejects.toThrow('no remaining')
  })

  it('does not call the order refunded when the provider refunds only one of them', async () => {
    const s = await withUpsell()
    await handleCommercePaymentEvent(event('refund.succeeded', 'psp_upsell', { refundId: 'x', amount: usd(1200) }))
    expect(await state(s)).toMatchObject({ order: 'PROCESSING', stock: 8 })
  })

  it('refunds only the rest when a stopped refund is retried', async () => {
    const s = await withUpsell()
    const seen: number[] = []
    let broken = true
    const input = {
      orderId: s.order,
      amountCents: 6000,
      idempotencyKey: 'whole',
      refundPayment: async (c: { transactionId: string | null, amountCents: number }) => {
        if (c.transactionId === 'psp_upsell' && broken)
          throw refused()
        seen.push(c.amountCents)
        return { refundId: `re_${seen.length}` }
      },
    }
    const stopped = await refundOrder(input).catch(error => error)
    expect(stopped).toBeInstanceOf(RefundIncompleteError)
    expect(stopped.result).toMatchObject({ refundAmountCents: 5000, remainingRefundableCents: 1200 })
    expect(Number((await row('payments', s.upsell)).refund_amount)).toBe(0)

    broken = false
    await refundOrder(input)
    expect(seen).toEqual([5000, 1000])
    expect(await refundOrder(input)).toMatchObject({ refundAmountCents: 6000 })
    expect(seen).toHaveLength(2)
  })

  it('never refunds the declined attempt before the payment that worked', async () => {
    const order = await insert('orders', { status: 'PROCESSING', order_type: 'delivery', total_amount: 900 })
    await insert('payments', { order_id: order, transaction_id: 'psp_declined', amount: 900, method: 'creditCard', status: 'failed' })
    const good = await insert('payments', { order_id: order, transaction_id: 'psp_good', amount: 900, method: 'creditCard', status: 'succeeded' })
    expect(await refundOrder({ orderId: order })).toMatchObject({ paymentId: good, orderStatus: 'REFUNDED' })
  })
})

describe('an event that arrives before its payment', () => {
  const kept = async () => await db.selectFrom('unmatched_payment_events' as any).selectAll().execute() as any[]

  it('is applied when checkout commits', async () => {
    expect(await handleCommercePaymentEvent(event('payment.succeeded', 'psp_early'))).toBe(true)
    expect(await kept()).toHaveLength(1)
    // What the provider said about the shopper is not kept with it.
    expect((await kept())[0].payload).not.toContain('secret')

    const placed = await placeOrder({ order: { total_amount: 900, order_type: 'delivery' } as any, payment: { transaction_id: 'psp_early', amount: 900, method: 'creditCard', status: 'pending' } as any })
    if (!placed.ok)
      throw placed.error
    expect([placed.order.status, placed.payment?.status]).toEqual(['PROCESSING', 'succeeded'])
    expect(await kept()).toHaveLength(0)
  })

  it('is applied when a payment is stored on its own, or by the sweep', async () => {
    const order = await insert('orders', { status: 'PENDING', order_type: 'delivery', total_amount: 900 })
    await handleCommercePaymentEvent(event('payment.succeeded', 'psp_stored'))
    expect((await storePayment({ order_id: order, transaction_id: 'psp_stored', amount: 900, method: 'creditCard' } as any))?.status).toBe('succeeded')

    await handleCommercePaymentEvent(event('payment.succeeded', 'psp_swept'))
    await handleCommercePaymentEvent(event('payment.succeeded', 'psp_never'))
    const late = await seed({ status: 'PENDING', paymentStatus: 'pending', reference: 'psp_swept' })
    expect(await applyAllUnmatchedPaymentEvents()).toBe(1)
    expect((await state(late)).order).toBe('PROCESSING')
    expect((await kept()).map(k => k.reference)).toEqual(['psp_never'])
  })
})
