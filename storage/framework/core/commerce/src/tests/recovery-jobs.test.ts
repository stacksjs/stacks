import type { RecoverableCartDispatchPayload } from '../orders/abandoned-cart'
import type { PaymentDriver, PaymentOperation, RefundOptions } from '@stacksjs/payments'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { config } from '@stacksjs/config'
import { db } from '@stacksjs/database'
import { migrateFrameworkFeatureTables } from '@stacksjs/database/runtime'
import { listen, off } from '@stacksjs/events'
import { log } from '@stacksjs/logging'
import { formatDate } from '@stacksjs/orm'
import { AdyenDriver, PaymentProviderError, PaymentUnsupportedError, registerPaymentDriver } from '@stacksjs/payments'
import cleanupCarts from '../../../../defaults/app/Jobs/Commerce/CleanupAbandonedCartsJob'
import recoverCarts from '../../../../defaults/app/Jobs/Commerce/DispatchAbandonedCartRecoveryJob'
import releaseUpsells from '../../../../defaults/app/Jobs/Commerce/ReleaseStaleUpsellsJob'
import retryRefunds from '../../../../defaults/app/Jobs/Commerce/RetryUnconfirmedRefundsJob'
import { update as updateCart } from '../carts/update'
import { CartRecoveryNotMigratedError, dispatchAbandonedCartRecovery, findRecoverableCarts } from '../orders/abandoned-cart'
import { refundOrder, RefundUnconfirmedError } from '../orders/refund'
import { resetRefundLedgerSupport } from '../orders/refund-ledger'
import { refundWith } from '../orders/refund-with'
import { wasRefusedByProvider } from '../utils/provider-refusal'
import { refreshDatabase } from './setup'

/**
 * The default jobs that recover what a crash or a timeout left undecided,
 * against real rows and drivers that only record what they are asked.
 */

const settings = config as unknown as { payment: Record<string, unknown>, commerce: Record<string, unknown> }
const saved = { payment: settings.payment, commerce: settings.commerce }

interface Asked { driver: string, paymentId: string, options: RefundOptions }
let asked: Asked[] = []
let answer: () => unknown = () => ({ id: 're_1', status: 'succeeded' })

/** A provider that is never contacted: it notes each request and answers as told. */
function recordingDriver(name: string, capabilities: PaymentOperation[]): PaymentDriver {
  return {
    name,
    capabilities: new Set(capabilities),
    refund: async (paymentId: string, options: RefundOptions = {}) => {
      asked.push({ driver: name, paymentId, options })
      const result = answer() as { id: string, status: string }
      return { paymentId, amount: null, raw: null, ...result }
    },
  } as unknown as PaymentDriver
}
registerPaymentDriver('recorded', () => recordingDriver('recorded', ['refund', 'idempotentRefunds']))
registerPaymentDriver('recorded-old', () => recordingDriver('recorded-old', ['refund', 'idempotentRefunds']))
registerPaymentDriver('keyless', () => recordingDriver('keyless', ['refund']))

beforeAll(async () => {
  expect(await migrateFrameworkFeatureTables({ tables: ['refunds'], driver: 'sqlite' })).toMatchObject({ success: true })
  resetRefundLedgerSupport()
})
afterAll(async () => {
  await db.unsafe('DROP TABLE refunds').execute()
  resetRefundLedgerSupport()
})
beforeEach(async () => {
  await refreshDatabase()
  await db.unsafe('DELETE FROM refunds').execute()
  settings.payment = { driver: 'recorded' }
  settings.commerce = { enabled: true, currency: 'USD', cartRetentionDays: 90 }
  asked = []
  answer = () => ({ id: 're_1', status: 'succeeded' })
})
afterEach(() => {
  settings.payment = saved.payment
  settings.commerce = saved.commerce
})

let slugs = 0
async function insert(table: string, values: Record<string, unknown>): Promise<number> {
  await db.insertInto(table as any).values({ created_at: formatDate(new Date()), ...values } as any).execute()
  return Number((await db.selectFrom(table as any).select(['id']).orderBy('id', 'desc').limit(1).executeTakeFirst() as any).id)
}
const all = async (table: string): Promise<any[]> => await db.selectFrom(table as any).selectAll().orderBy('id', 'asc').execute() as any[]
const ago = (minutes: number): string => formatDate(new Date(Date.now() - minutes * 60_000))

describe('Commerce/RetryUnconfirmedRefundsJob', () => {
  /** An order whose refund timed out `minutes` ago. */
  async function lostRefund(options: { minutes?: number, provider?: string | null, reference?: string | null, reason?: string } = {}) {
    const order = await insert('orders', { status: 'PROCESSING', order_type: 'delivery', total_amount: 5000, currency: 'EUR' })
    const payment = await insert('payments', { order_id: order, transaction_id: options.reference === undefined ? `pay_${order}` : options.reference, payment_provider: options.provider ?? null, amount: 5000, currency: 'EUR', method: 'creditCard', status: 'succeeded' })
    const lost = await refundOrder({ orderId: order, amountCents: 1999, reason: options.reason, refundPayment: async () => { throw new Error('socket hang up') } }).catch(error => error)
    expect(lost).toBeInstanceOf(RefundUnconfirmedError)
    const then = ago(options.minutes ?? 20)
    await db.updateTable('refunds' as any).set({ created_at: then, updated_at: then } as any).where('order_id', '=', order).execute()
    const [refund] = await db.selectFrom('refunds' as any).where('order_id', '=', order).selectAll().execute() as any[]
    return { order, payment, refund: Number(refund.id), key: lost.idempotencyKey as string }
  }

  it('repeats a lost refund once, under its own key, in minor units of the payment\'s currency', async () => {
    const lost = await lostRefund()
    expect(await retryRefunds.handle!()).toMatchObject({ settled: [lost.refund] })
    expect(asked).toEqual([{ driver: 'recorded', paymentId: `pay_${lost.order}`, options: { amount: { amount: 1999, currency: 'eur' }, idempotencyKey: lost.key } }])
    expect((await all('refunds'))[0]).toMatchObject({ status: 'succeeded', provider_refund_id: 're_1' })
    expect(Number((await all('payments'))[0].refund_amount)).toBe(1999)

    expect(await retryRefunds.handle!()).toMatchObject({ settled: [] })
    expect(asked).toHaveLength(1)
  })

  it('does not ask twice when two runs overlap', async () => {
    const lost = await lostRefund()
    answer = () => Bun.sleep(20).then(() => ({ id: 're_1', status: 'succeeded' }))
    const runs = await Promise.all([retryRefunds.handle!(), retryRefunds.handle!()]) as any[]
    expect(asked).toHaveLength(1)
    expect(runs.flatMap(run => run.settled)).toEqual([lost.refund])
  })

  it('goes to the provider that took the payment, not the one configured since', async () => {
    await lostRefund({ provider: 'recorded-old' })
    await retryRefunds.handle!()
    expect(asked.map(request => request.driver)).toEqual(['recorded-old'])
  })

  it('leaves the refund open, and asks nobody, when that provider has no credentials here or is unknown', async () => {
    const adyen = await lostRefund({ provider: 'adyen' })
    const pos = await lostRefund({ provider: 'pos' })
    settings.payment = { driver: 'recorded', adyen: { apiKey: '', merchantAccount: '' } }
    expect(await retryRefunds.handle!()).toMatchObject({ settled: [], failed: [], unconfirmed: [adyen.refund, pos.refund] })
    expect(asked).toEqual([])
    expect((await all('refunds')).map(row => row.status)).toEqual(['pending', 'pending'])
  })

  it('never repeats a refund at a provider that would make it twice', async () => {
    settings.payment = { driver: 'keyless' }
    const lost = await lostRefund()
    expect(await retryRefunds.handle!()).toMatchObject({ settled: [], failed: [], unconfirmed: [lost.refund] })
    expect(asked).toEqual([])
    expect(Number((await all('payments'))[0].refund_amount)).toBe(1999)
  })

  it('leaves alone a payment with no provider reference', async () => {
    const lost = await lostRefund({ reference: null })
    expect(await retryRefunds.handle!()).toMatchObject({ unconfirmed: [lost.refund] })
    expect(asked).toEqual([])
  })

  it('releases the amount only when the provider definitely turned it down', async () => {
    const lost = await lostRefund()
    answer = () => { throw new PaymentProviderError('recorded', 401, 'Invalid API key') }
    expect(await retryRefunds.handle!()).toMatchObject({ failed: [], unconfirmed: [lost.refund] })
    expect(Number((await all('payments'))[0].refund_amount)).toBe(1999)

    await db.updateTable('refunds' as any).set({ updated_at: ago(20) } as any).where('id', '=', lost.refund).execute()
    answer = () => { throw new PaymentProviderError('recorded', 400, 'Charge disputed') }
    expect(await retryRefunds.handle!()).toMatchObject({ failed: [lost.refund] })
    expect(Number((await all('payments'))[0].refund_amount)).toBe(0)
  })

  it('reports a refund too old to repeat once, however often it runs', async () => {
    const lost = await lostRefund({ minutes: 25 * 60 })
    const warn = spyOn(log, 'warn')
    try {
      expect(await retryRefunds.handle!()).toMatchObject({ tooOld: [lost.refund] })
      expect(await retryRefunds.handle!()).toMatchObject({ tooOld: [lost.refund] })
      const said = warn.mock.calls.map(call => String(call[0])).filter(message => message.includes('too old to repeat'))
      expect(said).toHaveLength(1)
      expect(said[0]).toContain(String(lost.refund))
    }
    finally {
      warn.mockRestore()
    }
    expect(asked).toEqual([])
  })

  it('does nothing without a payment provider', async () => {
    await lostRefund()
    settings.payment = { driver: 'adyen', adyen: { apiKey: '', merchantAccount: '' } }
    expect(await retryRefunds.handle!()).toMatchObject({ skipped: true })
    expect((await all('refunds'))[0].status).toBe('pending')
  })
})

describe('refundWith', () => {
  const request = { orderId: 1, paymentId: 2, transactionId: 'PSP1', amountCents: 1500, cashAmountCents: 1000, creditAmountCents: 500, taxDeltaCents: 0, idempotencyKey: 'refund-1', currency: 'EUR', paymentProvider: 'adyen', repeated: false }

  it('makes the same Adyen request when a refund is repeated', async () => {
    const sent: Array<{ key: string | null, body: string }> = []
    const fake = (async (_url: unknown, init: RequestInit) => {
      sent.push({ key: new Headers(init.headers).get('Idempotency-Key'), body: String(init.body) })
      return Response.json({ pspReference: 'R1', status: 'received' })
    }) as unknown as typeof fetch
    const refund = refundWith(new AdyenDriver({ apiKey: 'k', merchantAccount: 'Shop', environment: 'test' }, { fetch: fake }))
    expect(await refund({ ...request, reason: 'Arrived broken' })).toMatchObject({ refundId: 'R1', status: 'pending' })
    await refund({ ...request, reason: 'Arrived broken', repeated: true })
    expect(sent[1]).toEqual(sent[0]!)
    // Only the part the provider was paid, and not the account credit.
    expect(JSON.parse(sent[0]!.body)).toEqual({ merchantAccount: 'Shop', amount: { value: 1000, currency: 'EUR' }, reference: 'refund-1' })
  })

  it('asks for nothing when the refund is all account credit', async () => {
    expect(await refundWith(recordingDriver('recorded', []))({ ...request, cashAmountCents: 0, creditAmountCents: 1500 })).toBeUndefined()
    expect(asked).toEqual([])
  })

  it('passes on the reasons a provider knows', async () => {
    await refundWith(recordingDriver('recorded', []))({ ...request, reason: 'duplicate' })
    expect(asked[0]!.options.reason).toBe('duplicate')
  })
})

describe('wasRefusedByProvider', () => {
  it('does not take a complaint about a used idempotency key for a refusal', () => {
    expect(wasRefusedByProvider({ type: 'StripeIdempotencyError', rawType: 'idempotency_error', statusCode: 400 })).toBe(false)
    expect(wasRefusedByProvider(new PaymentProviderError('adyen', 422, 'request already processed or in progress', '704'))).toBe(false)
    expect(wasRefusedByProvider(new PaymentProviderError('adyen', 422, 'No such charge', '167'))).toBe(true)
  })

  it('learns nothing about the first request from a repeat that was turned away at the door', () => {
    for (const error of [new PaymentProviderError('x', 401, ''), new PaymentProviderError('x', 403, ''), new PaymentProviderError('x', 429, ''), new PaymentUnsupportedError('x', 'refund')]) {
      expect(wasRefusedByProvider(error)).toBe(true)
      expect(wasRefusedByProvider(error, { repeated: true })).toBe(false)
    }
    expect(wasRefusedByProvider(new PaymentProviderError('x', 400, ''), { repeated: true })).toBe(true)
  })
})

describe('Commerce/ReleaseStaleUpsellsJob', () => {
  it('puts back the stock of an offer that was never paid, after an hour', async () => {
    const product = await insert('products', { name: 'Socks', slug: `socks-${++slugs}`, price: 1000, preparation_time: 1, inventory_count: 5 })
    const pending = (updated: string) => insert('post_purchase_offer_responses', { post_purchase_offer_id: ++slugs, order_id: 1, product_id: product, quantity: 2, status: 'pending', updated_at: updated })
    const stale = await pending(ago(61))
    const waiting = await pending(ago(30))

    expect(await releaseUpsells.handle!()).toEqual({ released: 1 })
    expect(await releaseUpsells.handle!()).toEqual({ released: 0 })
    const rows = await all('post_purchase_offer_responses')
    expect(rows.map(row => [Number(row.id), row.status])).toEqual([[stale, 'failed'], [waiting, 'pending']])
    expect(Number((await all('products'))[0].inventory_count)).toBe(7)
  })
})

describe('Commerce/CleanupAbandonedCartsJob', () => {
  const DAY = 24 * 60
  async function cart(days: number): Promise<number> {
    const id = await insert('carts', { status: 'active', currency: 'USD', total_items: 1, subtotal: 100, total: 100, expires_at: '2099-01-01 00:00:00', created_at: ago(days * DAY), updated_at: ago(days * DAY) })
    await insert('cart_items', { cart_id: id, product_name: 'Lamp', quantity: 1, unit_price: 100, total_price: 100 })
    return id
  }
  const cartIds = async () => (await all('carts')).map(row => Number(row.id))

  it('deletes carts past 90 days by default, with their lines', async () => {
    await cart(91)
    const kept = await cart(89)
    settings.commerce = { enabled: true }
    expect(await cleanupCarts.handle!()).toEqual({ deleted: 1 })
    expect(await cartIds()).toEqual([kept])
    expect((await all('cart_items')).map(row => Number(row.cart_id))).toEqual([kept])
  })

  it('follows commerce.cartRetentionDays, and false keeps every cart', async () => {
    await cart(400)
    const recent = await cart(5)
    settings.commerce = { enabled: true, cartRetentionDays: false }
    expect(await cleanupCarts.handle!()).toMatchObject({ deleted: 0, skipped: true })
    expect(await cartIds()).toHaveLength(2)
    settings.commerce = { enabled: true, cartRetentionDays: 30 }
    expect(await cleanupCarts.handle!()).toEqual({ deleted: 1 })
    expect(await cartIds()).toEqual([recent])
  })

  it('works through a backlog in batches, up to a limit per run', async () => {
    for (let index = 0; index < 5; index++)
      await cart(100)
    expect(await cleanupCarts.handle!({ batchSize: 2, maxBatches: 2 })).toEqual({ deleted: 4 })
    expect(await cleanupCarts.handle!({ batchSize: 2 })).toEqual({ deleted: 1 })
  })

  it('refuses a retention that is not a number of days, and deletes nothing', async () => {
    await cart(400)
    for (const cartRetentionDays of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '30', true]) {
      settings.commerce = { enabled: true, cartRetentionDays }
      await expect(cleanupCarts.handle!()).rejects.toThrow('cartRetentionDays')
    }
    expect(await cartIds()).toHaveLength(1)
  })
})

describe('Commerce/DispatchAbandonedCartRecoveryJob', () => {
  const secret = 'recovery-jobs-test-secret'
  const HOUR = 60
  /** Minutes from now, as a run or a shopper at that moment would see it. */
  const at = (minutes: number): Date => new Date(Date.now() + minutes * 60_000)
  const leftAt = async (id: number) => (await all('carts')).find(row => Number(row.id) === id)?.updated_at

  let announced: number[] = []
  let listener: (payload: RecoverableCartDispatchPayload) => Promise<void> | void = () => {}
  const topic = 'commerce:cart.abandoned' as never
  const receive = async (payload: RecoverableCartDispatchPayload) => {
    await listener(payload)
    announced.push(payload.cart.id)
  }
  beforeEach(() => {
    announced = []
    listener = () => {}
    listen(topic, receive)
  })
  afterEach(() => off(topic, receive))

  const cart = (minutesIdle: number, values: Record<string, unknown> = {}) => insert('carts', {
    status: 'active', currency: 'USD', total_items: 1, subtotal: 100, total: 100, expires_at: '2099-01-01 00:00:00', updated_at: ago(minutesIdle), ...values,
  })
  /** What the storefront writes when the shopper changes the cart. */
  const touch = (id: number, when: Date) => db.updateTable('carts' as any).set({ total_items: 2, updated_at: formatDate(when) } as any).where('id', '=', id).execute()
  const run = (minutes = 0) => recoverCarts.handle!({ secret, now: at(minutes) }) as Promise<any>

  it('announces a cart once, however often it runs, and leaves its idle clock alone', async () => {
    const id = await cart(90)
    const left = await leftAt(id)
    expect(await run()).toMatchObject({ scanned: 1, dispatched: 1, failed: 0 })
    for (let hour = 1; hour < 71; hour++)
      expect(await run(hour * HOUR)).toMatchObject({ scanned: 0, dispatched: 0 })
    expect(announced).toEqual([id])
    expect(await leftAt(id)).toBe(left)
  })

  it('announces a cart again when the shopper came back and left again', async () => {
    const id = await cart(90)
    await run()
    await touch(id, at(3 * HOUR))
    await run(3 * HOUR + 30)
    expect(announced).toEqual([id])
    await run(4 * HOUR + 30)
    await run(5 * HOUR + 30)
    expect(announced).toEqual([id, id])
  })

  it('announces a cart again after its listener failed, and only until it succeeds', async () => {
    const failing = await cart(90)
    const fine = await cart(100)
    const left = await leftAt(failing)
    listener = ({ cart }) => {
      if (cart.id === failing)
        throw new Error('mail server is down')
    }
    expect(await run()).toMatchObject({ dispatched: 1, failed: 1 })
    expect(await run(HOUR)).toMatchObject({ scanned: 1, dispatched: 0, failed: 1 })
    expect(announced).toEqual([fine])
    expect(await leftAt(failing)).toBe(left)

    listener = () => {}
    expect(await run(2 * HOUR)).toMatchObject({ scanned: 1, dispatched: 1 })
    expect(await run(3 * HOUR)).toMatchObject({ scanned: 0 })
    expect(announced).toEqual([fine, failing])
  })

  it('keeps a cart due while nothing listens', async () => {
    const id = await cart(90)
    off(topic, receive)
    expect(await run()).toMatchObject({ dispatched: 0, failed: 1 })
    listen(topic, receive)
    await run(HOUR)
    expect(announced).toEqual([id])
  })

  it('does not take what the listener writes to the cart for the shopper coming back', async () => {
    const id = await cart(90)
    listener = async ({ cart }) => { await updateCart(cart.id, { notes: 'reminded' } as any) }
    await run()
    await run(2 * HOUR)
    expect(announced).toEqual([id])

    await touch(id, at(3 * HOUR))
    await run(5 * HOUR)
    expect(announced).toEqual([id, id])
  })

  it('skips a cart another server announced, or the shopper returned to, since the scan', async () => {
    const first = await cart(70)
    const taken = await cart(80)
    const back = await cart(90)
    let other: any
    listener = async ({ cart }) => {
      if (cart.id !== first || other)
        return
      await touch(back, new Date())
      other = {}
      other = await run()
    }
    expect(await run()).toMatchObject({ scanned: 3, dispatched: 1, failed: 0 })
    expect(other).toMatchObject({ scanned: 1, dispatched: 1 })
    expect(announced.sort()).toEqual([first, taken])
  })

  it('reaches older carts once the newest ones are announced', async () => {
    const ids: number[] = []
    for (let index = 0; index < 5; index++)
      ids.push(await cart(90 + index))
    for (let hour = 0; hour < 5; hour++)
      expect(await dispatchAbandonedCartRecovery({ secret, limit: 1, onRecoverable: ({ cart }) => { announced.push(cart.id) } })).toMatchObject({ dispatched: 1 })
    expect(announced).toEqual(ids)
    expect(await findRecoverableCarts()).toHaveLength(5)
    expect(await findRecoverableCarts({ unannouncedOnly: true })).toEqual([])
  })

  it('announces nothing, and says why, until the app has run the migration', async () => {
    const id = await cart(90)
    await db.unsafe('ALTER TABLE carts DROP COLUMN recovery_announced_for').execute()
    const warn = spyOn(log, 'warn')
    try {
      expect(await run()).toMatchObject({ skipped: true, dispatched: 0 })
      expect(warn.mock.calls.map(call => String(call[0]))).toEqual([expect.stringContaining('buddy migrate')])
      await expect(dispatchAbandonedCartRecovery({ secret, onRecoverable: receive })).rejects.toBeInstanceOf(CartRecoveryNotMigratedError)
      expect(announced).toEqual([])
    }
    finally {
      warn.mockRestore()
      await db.unsafe('ALTER TABLE carts ADD COLUMN recovery_announced_for TEXT').execute()
    }
    await run()
    expect(announced).toEqual([id])
  })
})
