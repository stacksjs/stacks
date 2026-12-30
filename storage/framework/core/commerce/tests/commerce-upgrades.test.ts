import type { PaymentEvent } from '@stacksjs/payments'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { db } from '@stacksjs/database'
import { formatDate } from '@stacksjs/orm'
import {
  availableStock,
  breakdownFor,
  calculateReceiptsSummary,
  confirmInventoryHold,
  createCartRecoveryToken,
  createDatabaseInventoryHoldStore,
  createMemoryInventoryHoldStore,
  dispatchAbandonedCartRecovery,
  downloadReceipts,
  exportReceiptsToCsv,
  exportReceiptsToJson,
  findRecoverableCarts,
  InvalidOrderTransitionError,
  orders,
  refundOrder,
  REFUNDS_SCHEMA_SQL,
  releaseExpiredHolds,
  releaseInventoryHold,
  reserveInventory,
  sanitizeCsvCell,
  setInventoryHoldStore,
  verifyCartRecoveryToken,
} from '../src/index'
import { resetRefundLedgerSupport } from '../src/orders/refund-ledger'
import { refreshDatabase } from '../src/tests/setup'

const RECOVERY_SECRET = 'commerce-test-recovery-secret-32bytes!'

beforeAll(async () => {
  await db.unsafe(REFUNDS_SCHEMA_SQL).execute()
})

beforeEach(async () => {
  await refreshDatabase()
  setInventoryHoldStore(null)
  await db.unsafe('DELETE FROM refunds').execute()
})

afterAll(() => {
  setInventoryHoldStore(null)
})

async function seedOrder(opts: {
  status?: string
  totalAmount?: number
  transactionId?: string
  paymentStatus?: string
  items?: Array<{ productId: number, quantity: number, price: number }>
} = {}) {
  const now = formatDate(new Date())
  const totalAmount = opts.totalAmount ?? 5000
  await db.insertInto('orders').values({
    status: opts.status ?? 'PENDING',
    order_type: 'delivery',
    total_amount: totalAmount,
    created_at: now,
    updated_at: now,
  }).execute()
  const order = await db.selectFrom('orders').selectAll().orderBy('id', 'desc').executeTakeFirst() as { id: number }

  let paymentId: number | null = null
  if (opts.transactionId !== undefined) {
    await db.insertInto('payments').values({
      order_id: order.id,
      transaction_id: opts.transactionId,
      amount: totalAmount,
      method: 'creditCard',
      status: opts.paymentStatus ?? 'pending',
      refund_amount: 0,
      created_at: now,
      updated_at: now,
    }).execute()
    const payment = await db.selectFrom('payments').where('order_id', '=', order.id).selectAll().executeTakeFirst() as { id: number }
    paymentId = Number(payment.id)
  }

  if (opts.items?.length) {
    for (const item of opts.items) {
      await db.insertInto('order_items').values({
        order_id: order.id,
        product_id: item.productId,
        quantity: item.quantity,
        price: item.price,
        created_at: now,
        updated_at: now,
      }).execute()
    }
  }

  return { orderId: Number(order.id), paymentId }
}

let productSeq = 1
async function seedProduct(name: string, price: number, inventoryCount: number): Promise<number> {
  const now = formatDate(new Date())
  const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${productSeq++}`
  await db.insertInto('products').values({
    name,
    slug,
    price,
    inventory_count: inventoryCount,
    is_available: true,
    preparation_time: 5,
    created_at: now,
    updated_at: now,
  }).execute()
  const row = await db.selectFrom('products').selectAll().orderBy('id', 'desc').executeTakeFirst() as { id: number }
  return Number(row.id)
}

function makePaymentEvent(overrides: Partial<PaymentEvent>): PaymentEvent {
  return {
    provider: 'stripe',
    id: 'evt_1',
    type: 'payment.succeeded',
    providerType: 'test',
    reference: 'pi_test',
    merchantReference: null,
    amount: null,
    reason: null,
    raw: {},
    ...overrides,
  }
}

describe('Order state-machine enforcement & PARTIALLY_REFUNDED', () => {
  it('supports PARTIALLY_REFUNDED transitions in canTransition', () => {
    expect(orders.canTransition('PROCESSING', 'PARTIALLY_REFUNDED')).toBe(true)
    expect(orders.canTransition('DELIVERED', 'PARTIALLY_REFUNDED')).toBe(true)
    expect(orders.canTransition('PARTIALLY_REFUNDED', 'REFUNDED')).toBe(true)
    expect(orders.canTransition('PARTIALLY_REFUNDED', 'SHIPPED')).toBe(true)
    expect(orders.canTransition('REFUNDED', 'PARTIALLY_REFUNDED')).toBe(false)
    expect(orders.canTransition('SHIPPED', 'PENDING')).toBe(false)
  })

  it('rejects illegal status transitions in orders.update unless { force: true } is supplied', async () => {
    const { orderId } = await seedOrder({ status: 'SHIPPED' })

    await expect(orders.update(orderId, { status: 'PENDING' })).rejects.toThrow(InvalidOrderTransitionError)

    const stillShipped = await orders.fetchById(orderId)
    expect(stillShipped?.status).toBe('SHIPPED')

    // Valid transition works
    const delivered = await orders.update(orderId, { status: 'DELIVERED' })
    expect(delivered?.status).toBe('DELIVERED')

    // Explicit force override bypasses guard
    const forced = await orders.update(orderId, { status: 'PROCESSING' }, { force: true })
    expect(forced?.status).toBe('PROCESSING')
  })

  it('gives stock back on a cancellation, and takes it again on a reopening', async () => {
    const productId = await seedProduct('Vase', 1000, 3)
    const stock = async () => Number((await db.selectFrom('products').where('id', '=', productId).selectAll().executeTakeFirst() as any).inventory_count)
    const { orderId } = await seedOrder({ status: 'PROCESSING', items: [{ productId, quantity: 2, price: 1000 }] })

    expect((await orders.update(orderId, { status: 'CANCELLED', special_instructions: 'Changed their mind' } as never))).toMatchObject({ status: 'CANCELLED', special_instructions: 'Changed their mind' })
    expect(await stock()).toBe(5)
    // Already cancelled, so there is nothing more to give back.
    await orders.updateStatus(orderId, 'CANCELLED')
    expect(await orders.softDelete(orderId)).toBe(true)
    expect(await stock()).toBe(5)

    await orders.updateStatus(orderId, 'PROCESSING')
    expect(await stock()).toBe(3)

    expect(await orders.softDelete(orderId)).toBe(true)
    expect((await orders.fetchById(orderId))?.status).toBe('CANCELLED')
    await db.updateTable('products').set({ inventory_count: 1 }).where('id', '=', productId).execute()
    await expect(orders.updateStatus(orderId, 'PROCESSING')).rejects.toThrow(orders.OrderStockUnavailableError)
    expect((await orders.fetchById(orderId))?.status).toBe('CANCELLED')
    expect(await stock()).toBe(1)
  })

  it('does not call an order refunded that nobody refunded', async () => {
    const { orderId } = await seedOrder({ status: 'PROCESSING', transactionId: 'pi_unrefunded', paymentStatus: 'succeeded' })
    for (const status of ['REFUNDED', 'PARTIALLY_REFUNDED'] as const) {
      await expect(orders.update(orderId, { status })).rejects.toThrow(InvalidOrderTransitionError)
      await expect(orders.updateStatus(orderId, status)).rejects.toThrow('refunding the order')
    }
    expect((await orders.fetchById(orderId))?.status).toBe('PROCESSING')
    const { orderId: delivered } = await seedOrder({ status: 'DELIVERED' })
    await expect(orders.softDelete(delivered)).rejects.toThrow(InvalidOrderTransitionError)
  })

  it('cancels and reopens an order in an app whose products keep no inventory_count', async () => {
    // An app with its own products model, say one that counts stock in
    // `inventory_quantity`, has no column to give stock back to. Its products
    // are not tracked here, so the order moves and nothing is restocked.
    const productId = await seedProduct('Poster', 1000, 3)
    const { orderId } = await seedOrder({ status: 'PENDING', items: [{ productId, quantity: 2, price: 1000 }] })
    await db.unsafe('ALTER TABLE products RENAME COLUMN inventory_count TO inventory_quantity').execute()
    resetRefundLedgerSupport()
    try {
      expect(await orders.transitionStatus(orderId, 'PENDING', 'CANCELLED')).toBe(true)
      expect(await orders.transitionStatus(orderId, 'CANCELLED', 'PROCESSING')).toBe(true)
      const product = await db.selectFrom('products').where('id', '=', productId).selectAll().executeTakeFirst() as { inventory_quantity?: number }
      expect(Number(product.inventory_quantity)).toBe(3)
    }
    finally {
      await db.unsafe('ALTER TABLE products RENAME COLUMN inventory_quantity TO inventory_count').execute()
      resetRefundLedgerSupport()
    }
  })

  it('joins a transaction that is already open', async () => {
    const { orderId } = await seedOrder({ status: 'PENDING' })
    await expect(db.transaction(async () => {
      expect(await orders.transitionStatus(orderId, 'PENDING', 'CANCELLED')).toBe(true)
      throw new Error('undo')
    })).rejects.toThrow('undo')
    expect((await orders.fetchById(orderId))?.status).toBe('PENDING')
  })

  it('executes transitionStatus atomically on the transaction handle and rolls back on failure', async () => {
    const { orderId } = await seedOrder({ status: 'PENDING' })

    await expect(orders.transitionStatus(orderId, 'PENDING', 'PROCESSING', {
      apply: async () => {
        throw new Error('fulfilment boom')
      },
    })).rejects.toThrow('fulfilment boom')

    // Order must remain PENDING after transaction rollback
    const afterFail = await orders.fetchById(orderId)
    expect(afterFail?.status).toBe('PENDING')

    // Illegal transition throws InvalidOrderTransitionError
    await expect(orders.transitionStatus(orderId, 'PENDING', 'DELIVERED')).rejects.toThrow(InvalidOrderTransitionError)

    // Valid transition commits
    expect(await orders.transitionStatus(orderId, 'PENDING', 'PROCESSING')).toBe(true)
    expect((await orders.fetchById(orderId))?.status).toBe('PROCESSING')
  })
})

describe('Payment webhook idempotent emissions & inventory restoration', () => {
  it('emits order:paid and order:cancelled only on first new transition, never on duplicate retries', async () => {
    const eventsMod = await import('@stacksjs/events')
    const paidEvents: unknown[] = []
    const cancelledEvents: unknown[] = []
    const paidHandler = (payload: unknown) => { paidEvents.push(payload) }
    const cancelHandler = (payload: unknown) => { cancelledEvents.push(payload) }
    eventsMod.events.on('order:paid', paidHandler)
    eventsMod.events.on('order:cancelled', cancelHandler)

    try {
      await seedOrder({ status: 'PENDING', transactionId: 'pi_dedup_ok' })
      await orders.handleCommercePaymentEvent(makePaymentEvent({ id: 'evt_ok_1', type: 'payment.succeeded', reference: 'pi_dedup_ok' }))
      // Duplicate webhook retry with same id
      await orders.handleCommercePaymentEvent(makePaymentEvent({ id: 'evt_ok_1', type: 'payment.succeeded', reference: 'pi_dedup_ok' }))
      // Different event id on already-PROCESSING order should also not re-emit
      await orders.handleCommercePaymentEvent(makePaymentEvent({ id: 'evt_ok_2', type: 'payment.succeeded', reference: 'pi_dedup_ok' }))
      expect(paidEvents).toHaveLength(1)

      await seedOrder({ status: 'PENDING', transactionId: 'pi_dedup_fail' })
      await orders.handleCommercePaymentEvent(makePaymentEvent({ id: 'evt_fail_1', type: 'payment.failed', reference: 'pi_dedup_fail', reason: 'declined' }))
      await orders.handleCommercePaymentEvent(makePaymentEvent({ id: 'evt_fail_1', type: 'payment.failed', reference: 'pi_dedup_fail', reason: 'declined' }))
      expect(cancelledEvents).toHaveLength(1)
    }
    finally {
      eventsMod.events.off('order:paid', paidHandler)
      eventsMod.events.off('order:cancelled', cancelHandler)
    }
  })

  it('restores decremented product inventory on payment.failed and full refund.succeeded', async () => {
    const prodA = await seedProduct('Widget A', 1000, 8)
    const prodB = await seedProduct('Widget B', 1500, 5)

    // Case 1: payment.failed restores stock
    await seedOrder({
      status: 'PENDING',
      totalAmount: 3500,
      transactionId: 'pi_fail_restock',
      items: [
        { productId: prodA, quantity: 2, price: 1000 },
        { productId: prodB, quantity: 1, price: 1500 },
      ],
    })

    await orders.handleCommercePaymentEvent(makePaymentEvent({
      id: 'evt_fail_restock',
      type: 'payment.failed',
      reference: 'pi_fail_restock',
      reason: 'insufficient funds',
    }))

    const afterFailA = await db.selectFrom('products').where('id', '=', prodA).select(['inventory_count']).executeTakeFirst() as { inventory_count: number }
    const afterFailB = await db.selectFrom('products').where('id', '=', prodB).select(['inventory_count']).executeTakeFirst() as { inventory_count: number }
    expect(Number(afterFailA.inventory_count)).toBe(10)
    expect(Number(afterFailB.inventory_count)).toBe(6)

    // Case 2: full refund.succeeded restores stock
    await seedOrder({
      status: 'PROCESSING',
      totalAmount: 2000,
      transactionId: 'pi_refund_restock',
      paymentStatus: 'succeeded',
      items: [{ productId: prodA, quantity: 2, price: 1000 }],
    })

    await orders.handleCommercePaymentEvent(makePaymentEvent({
      id: 'evt_refund_restock',
      type: 'refund.succeeded',
      reference: 'pi_refund_restock',
      amount: { amount: 2000, currency: 'usd' },
    }))

    const afterRefundA = await db.selectFrom('products').where('id', '=', prodA).select(['inventory_count']).executeTakeFirst() as { inventory_count: number }
    expect(Number(afterRefundA.inventory_count)).toBe(12)
  })
})

describe('Checkout inventory stock-hold reservations (inventory-holds.ts)', () => {
  it('reserves, confirms, releases, expires holds and prevents concurrent overselling', async () => {
    const store = createMemoryInventoryHoldStore({ 101: 5 })
    const t0 = 1_700_000_000_000

    expect(await availableStock(101, { store, now: t0 })).toBe(5)

    // Reserve 3 units for 900s
    const r1 = await reserveInventory({ cartId: 'cart-1', productId: 101, quantity: 3, ttlSeconds: 900 }, { store, now: t0 })
    expect(r1.ok).toBe(true)
    if (!r1.ok) throw new Error('expected ok')
    expect(r1.availableAfter).toBe(2)
    expect(await availableStock(101, { store, now: t0 })).toBe(2)

    // Concurrent race for remaining 2 units: only one of two 2-unit requests may succeed
    const [raceA, raceB] = await Promise.all([
      reserveInventory({ cartId: 'cart-2', productId: 101, quantity: 2, ttlSeconds: 60 }, { store, now: t0 }),
      reserveInventory({ cartId: 'cart-3', productId: 101, quantity: 2, ttlSeconds: 60 }, { store, now: t0 }),
    ])
    expect([raceA.ok, raceB.ok].filter(Boolean)).toHaveLength(1)
    expect(await availableStock(101, { store, now: t0 })).toBe(0)

    // Release cart-1's 3-unit hold -> stock returns immediately
    const rel = await releaseInventoryHold(r1.hold.id, { store, now: t0 + 1000 })
    expect(rel.ok).toBe(true)
    expect(await availableStock(101, { store, now: t0 + 1000 })).toBe(3)

    // After 61s the 60s hold expires automatically and is swept by releaseExpiredHolds
    expect(await availableStock(101, { store, now: t0 + 61_000 })).toBe(5)
    const swept = await releaseExpiredHolds(t0 + 61_000, { store })
    expect(swept.released).toBe(1)

    // Confirming a fresh hold with decrementStock reduces physical stock
    const r2 = await reserveInventory({ cartId: 'cart-4', productId: 101, quantity: 2 }, { store, now: t0 + 70_000 })
    expect(r2.ok).toBe(true)
    if (!r2.ok) throw new Error('expected ok')
    const conf = await confirmInventoryHold(r2.hold.id, { store, now: t0 + 75_000, decrementStock: true })
    expect(conf.ok).toBe(true)
    expect(store.getStock(101)).toBe(3)
    expect(await availableStock(101, { store, now: t0 + 75_000 })).toBe(3)
  })

  it('works against the SQLite database-backed store', async () => {
    const prodId = await seedProduct('Limited Sneaker', 12000, 4)
    const dbStore = createDatabaseInventoryHoldStore()

    expect(await availableStock(prodId, { store: dbStore })).toBe(4)
    const res = await reserveInventory({ cartId: 77, productId: prodId, quantity: 3 }, { store: dbStore })
    expect(res.ok).toBe(true)
    expect(await availableStock(prodId, { store: dbStore })).toBe(1)

    if (res.ok) {
      const confirmed = await confirmInventoryHold(res.hold.id, { store: dbStore, decrementStock: true })
      expect(confirmed.ok).toBe(true)
    }

    const row = await db.selectFrom('products').where('id', '=', prodId).select(['inventory_count']).executeTakeFirst() as { inventory_count: number }
    expect(Number(row.inventory_count)).toBe(1)
  })
})

describe('refundOrder() orchestrator (orders/refund.ts)', () => {
  it('orchestrates partial then full refund with tender split, tax delta, gateway callback, restock, and audit records', async () => {
    const prodId = await seedProduct('Espresso Machine', 5000, 10)
    const { orderId } = await seedOrder({
      status: 'DELIVERED',
      totalAmount: 10000,
      transactionId: 'pi_orch_1',
      paymentStatus: 'succeeded',
      items: [{ productId: prodId, quantity: 2, price: 5000 }],
    })

    const gatewayCalls: Array<Record<string, unknown>> = []

    // 1. Partial refund of 4000 cents (3000 cash + 1000 credit remaining? No: 3000 cash remaining, 7000 credit remaining)
    const first = await refundOrder({
      orderId,
      amountCents: 4000,
      cashRemainingCents: 3000,
      creditRemainingCents: 7000,
      orderTaxCents: 825,
      reason: 'One item returned',
      idempotencyKey: 'ref-key-1',
      restockItems: [{ productId: prodId, quantity: 1 }],
      refundPayment: async (ctx) => {
        gatewayCalls.push({ ...ctx })
        return { refundId: 're_part_1', status: 'succeeded' }
      },
    })

    expect(first.isFullRefund).toBe(false)
    expect(first.orderStatus).toBe('PARTIALLY_REFUNDED')
    expect(first.paymentStatus).toBe('partiallyRefunded')
    expect(first.allocation).toEqual({ cash: 3000, credit: 1000 })
    expect(first.taxDeltaCents).toBe(330) // round(4000 * 825 / 10000)
    expect(first.remainingRefundableCents).toBe(6000)
    expect(first.providerRefundId).toBe('re_part_1')
    expect(first.persistedRefundRecord).toBe(true)
    expect(first.restocked).toEqual([{ productId: prodId, quantity: 1 }])
    expect(gatewayCalls).toHaveLength(1)

    const prodAfterFirst = await db.selectFrom('products').where('id', '=', prodId).select(['inventory_count']).executeTakeFirst() as { inventory_count: number }
    expect(Number(prodAfterFirst.inventory_count)).toBe(11)

    // 2. Remaining refund of 6000 cents -> transitions PARTIALLY_REFUNDED -> REFUNDED
    const second = await refundOrder({
      orderId,
      orderTaxCents: 825,
      reason: 'Second item returned',
      restockItems: [{ productId: prodId, quantity: 1 }],
      refundPayment: async () => ({ refundId: 're_part_2', status: 'succeeded' }),
    })

    expect(second.isFullRefund).toBe(true)
    expect(second.orderStatus).toBe('REFUNDED')
    expect(second.paymentStatus).toBe('refunded')
    expect(second.totalRefundedCents).toBe(10000)
    expect(second.remainingRefundableCents).toBe(0)
    // Cumulative tax deltas equal exact full order tax
    expect(first.taxDeltaCents + second.taxDeltaCents).toBe(825)

    const prodAfterSecond = await db.selectFrom('products').where('id', '=', prodId).select(['inventory_count']).executeTakeFirst() as { inventory_count: number }
    expect(Number(prodAfterSecond.inventory_count)).toBe(12)

    const refundRows = await db.selectFrom('refunds').where('order_id', '=', orderId).selectAll().execute()
    expect(refundRows).toHaveLength(2)

    // Further refund on REFUNDED order is rejected
    await expect(refundOrder({ orderId, amountCents: 100 })).rejects.toThrow()
  })

  it('aborts cleanly if payment gateway callback fails', async () => {
    const { orderId } = await seedOrder({
      status: 'PROCESSING',
      totalAmount: 2500,
      transactionId: 'pi_gw_fail',
      paymentStatus: 'succeeded',
    })

    await expect(refundOrder({
      orderId,
      refundPayment: async () => {
        throw new Error('Stripe gateway timeout')
      },
    })).rejects.toThrow('Stripe gateway timeout')

    expect((await orders.fetchById(orderId))?.status).toBe('PROCESSING')
  })
})

describe('Abandoned cart recovery (orders/abandoned-cart.ts)', () => {
  it('finds only recoverable carts within the age window and signs/verifies recovery tokens', async () => {
    const now = new Date('2026-06-15T12:00:00.000Z')
    const minsAgo = (m: number) => formatDate(new Date(now.getTime() - m * 60_000))

    const expiresAt = formatDate(new Date(now.getTime() + 7 * 24 * 3600_000))
    // Eligible: 2 hours old, active, 2 items
    await db.insertInto('carts').values([
      { status: 'active', total_items: 2, subtotal: 4000, total: 4000, currency: 'USD', email: 'buyer@example.com', expires_at: expiresAt, updated_at: minsAgo(120), created_at: minsAgo(150) },
      // Too fresh: 15 minutes old
      { status: 'active', total_items: 1, subtotal: 1000, total: 1000, currency: 'USD', email: 'fresh@example.com', expires_at: expiresAt, updated_at: minsAgo(15), created_at: minsAgo(20) },
      // Too old: 80 hours old (> 72h)
      { status: 'active', total_items: 1, subtotal: 1000, total: 1000, currency: 'USD', email: 'stale@example.com', expires_at: expiresAt, updated_at: minsAgo(80 * 60), created_at: minsAgo(81 * 60) },
      // Already converted
      { status: 'converted', total_items: 3, subtotal: 9000, total: 9000, currency: 'USD', email: 'done@example.com', expires_at: expiresAt, updated_at: minsAgo(180), created_at: minsAgo(200) },
      // Empty cart
      { status: 'active', total_items: 0, subtotal: 0, total: 0, currency: 'USD', email: 'empty@example.com', expires_at: expiresAt, updated_at: minsAgo(180), created_at: minsAgo(200) },
    ]).execute()

    const recoverable = await findRecoverableCarts({ olderThanMinutes: 60, maxAgeHours: 72, now })
    expect(recoverable).toHaveLength(1)
    expect(recoverable[0]?.email).toBe('buyer@example.com')

    // Token signing & verification
    const token = createCartRecoveryToken(recoverable[0]!.id, RECOVERY_SECRET, 24, now)
    const verified = verifyCartRecoveryToken(token, RECOVERY_SECRET, now.getTime() + 60_000)
    expect(verified.valid).toBe(true)
    if (verified.valid)
      expect(verified.cartId).toBe(recoverable[0]!.id)

    expect(verifyCartRecoveryToken(token, 'wrong-secret', now)).toEqual({ valid: false, reason: 'invalid-signature' })
    expect(verifyCartRecoveryToken(token, RECOVERY_SECRET, now.getTime() + 25 * 3600_000)).toEqual({ valid: false, reason: 'expired' })

    // Dispatch recovery emails
    const dispatchedTokens: string[] = []
    const summary = await dispatchAbandonedCartRecovery({
      olderThanMinutes: 60,
      maxAgeHours: 72,
      now,
      secret: RECOVERY_SECRET,
      onRecoverable: async ({ cart, token: recoveryToken }) => {
        expect(cart.email).toBe('buyer@example.com')
        dispatchedTokens.push(recoveryToken)
      },
    })

    expect(summary.scanned).toBe(1)
    expect(summary.dispatched).toBe(1)
    expect(summary.failed).toBe(0)
    expect(dispatchedTokens).toHaveLength(1)
  })
})

describe('Multi-component, regional, compound & VAT-inclusive tax wiring', () => {
  it('filters by country, region/state, postalPrefix, taxClass and computes compound taxes', () => {
    const rates = [
      { id: 1, code: 'gst', name: 'Federal GST', rate: 5, country: 'CA', region: '*', taxClass: 'standard', compound: false },
      { id: 2, code: 'qst', name: 'Quebec QST', rate: 9.975, country: 'CA', region: 'QC', postalPrefix: 'H', taxClass: 'standard', compound: true },
      { id: 3, code: 'pst', name: 'BC PST', rate: 7, country: 'CA', region: 'BC', taxClass: 'standard', compound: false },
      { id: 4, code: 'food', name: 'Zero-rated groceries', rate: 0, country: 'CA', region: '*', taxClass: 'groceries', compound: false },
    ]

    // Montreal (CA, QC, H3B 1A7): GST 5% on 10000 = 500; QST 9.975% compounded on 10500 = 1047
    const qc = breakdownFor(10000, rates, { country: 'CA', state: 'QC', postalPrefix: 'H3B 1A7', taxClass: 'standard' })
    expect(qc.components.map(c => c.code)).toEqual(['gst', 'qst'])
    expect(qc.components.map(c => c.amount)).toEqual([500, 1047])
    expect(qc.tax).toBe(1547)

    // Groceries class matches only the 0% groceries rule
    const groceries = breakdownFor(10000, rates, { country: 'CA', region: 'QC', taxClass: 'groceries' })
    expect(groceries.components.map(c => c.code)).toEqual(['food'])
    expect(groceries.tax).toBe(0)
  })

  it('extracts tax accurately in taxInclusive (VAT/GST) mode so net + tax === gross', () => {
    const euVat = [{ id: 1, code: 'vat', name: 'EU VAT', rate: 20, country: 'DE' }]
    const clean = breakdownFor(12000, euVat, { country: 'DE', taxInclusive: true })
    expect(clean.taxInclusive).toBe(true)
    expect(clean.gross).toBe(12000)
    expect(clean.net).toBe(10000)
    expect(clean.tax).toBe(2000)
    expect(clean.net! + clean.tax).toBe(clean.gross)

    // Odd cent amount reconciliation: 999 gross at 20% VAT
    const odd = breakdownFor(999, euVat, { country: 'DE', taxInclusive: true })
    expect(odd.net! + odd.tax).toBe(999)
  })

  it('wires multi-component tax breakdown and taxShipping into recomputeOrderTotals while preserving single taxRateId', async () => {
    const prodId = await seedProduct('Coffee Beans', 2000, 50)

    // Multi-component + taxShipping
    const multi = await orders.recomputeOrderTotals({
      items: [{ productId: prodId, quantity: 2 }], // subtotal = 4000
      shippingCents: 1000,
      taxShipping: true,
      taxRates: [
        { id: 1, code: 'state', name: 'State Tax', rate: 6 },
        { id: 2, code: 'county', name: 'County Tax', rate: 2 },
      ],
    })
    expect(multi.subtotalCents).toBe(4000)
    expect(multi.taxCents).toBe(400) // 8% of (4000 + 1000)
    expect(multi.totalCents).toBe(5400)
    expect(multi.taxBreakdown?.components.map(c => c.amount)).toEqual([300, 100])

    // Tax-inclusive mode does not double-add tax to totalCents
    const vatOrder = await orders.recomputeOrderTotals({
      items: [{ productId: prodId, quantity: 3, unitPriceCents: 4000 }], // gross = 12000
      taxRates: [{ id: 1, code: 'vat', name: 'VAT', rate: 20 }],
      taxOptions: { taxInclusive: true },
    })
    expect(vatOrder.taxCents).toBe(2000)
    expect(vatOrder.totalCents).toBe(12000)

    // Backward-compatible legacy single taxRateId (percentage stored in tax_rates.rate)
    const now = formatDate(new Date())
    await db.insertInto('tax_rates').values({
      name: 'Legacy Flat',
      rate: 10,
      type: 'Sales Tax',
      country: 'US',
      region: 'North America',
      status: 'active',
      created_at: now,
    }).execute()
    const rateRow = await db.selectFrom('tax_rates').selectAll().orderBy('id', 'desc').executeTakeFirst() as { id: number }

    const legacy = await orders.recomputeOrderTotals({
      items: [{ productId: prodId, quantity: 1 }],
      taxRateId: Number(rateRow.id),
      shippingCents: 500,
    })
    expect(legacy.taxCents).toBe(200)
    expect(legacy.totalCents).toBe(2700)
    expect(legacy.taxBreakdown).toBeUndefined()
  })
})

describe('Receipt export (CSV/JSON + formula injection) & dead file cleanup', () => {
  it('neutralizes CSV formula injection payloads and outputs CSV & JSON with summary totals', async () => {
    expect(sanitizeCsvCell('=CMD|\' /C calc\'!A0')).toBe('\'=CMD|\' /C calc\'!A0')
    expect(sanitizeCsvCell('+1+1')).toBe('\'+1+1')
    expect(sanitizeCsvCell('-2+3')).toBe('\'-2+3')
    expect(sanitizeCsvCell('@SUM(A1:A5)')).toBe('\'@SUM(A1:A5)')
    expect(sanitizeCsvCell('  =1+2')).toBe('\'  =1+2')
    expect(sanitizeCsvCell('Receipt-001')).toBe('Receipt-001')

    const sampleReceipts = [
      { id: 1, printer: '=HYPERLINK("http://evil")', document: 'Order, #101', timestamp: '2026-06-01T10:00:00Z', status: 'success', size: 24, pages: 2, duration: 4 },
      { id: 2, printer: 'Kitchen-1', document: '+SUM(A1:A9)', timestamp: '2026-06-01T10:05:00Z', status: 'failed', size: 16, pages: 1, duration: 8 },
    ] as any[]

    const summary = calculateReceiptsSummary(sampleReceipts)
    expect(summary).toEqual({
      totalReceipts: 2,
      successCount: 1,
      failedCount: 1,
      warningCount: 0,
      successRate: 50,
      totalSize: 40,
      totalPages: 3,
      totalDuration: 12,
      averageDuration: 6,
    })

    const csv = await exportReceiptsToCsv({ receipts: sampleReceipts })
    expect(csv).toContain('Receipt ID,Printer,Document,Timestamp,Status,Size,Pages,Duration')
    expect(csv).toContain('"\'=HYPERLINK(""http://evil"")"')
    expect(csv).toContain('"Order, #101"')
    expect(csv).toContain('\'+SUM(A1:A9)')
    expect(csv).toContain('TOTAL,Receipts: 2,Success: 1 | Failed: 1 | Warning: 0,,50%,40,3,12')

    const json = await exportReceiptsToJson({ receipts: sampleReceipts })
    const parsed = JSON.parse(json)
    expect(parsed.summary).toEqual(summary)
    expect(parsed.receipts).toHaveLength(2)

    const csvResponse = await downloadReceipts('csv', 'daily.csv', { receipts: sampleReceipts })
    expect(csvResponse.headers.get('Content-Type')).toContain('text/csv')
    expect(csvResponse.headers.get('Content-Disposition')).toContain('daily.csv')

    const jsonResponse = await downloadReceipts('json', 'daily.json', { receipts: sampleReceipts })
    expect(jsonResponse.headers.get('Content-Type')).toContain('application/json')
  })

  it('removed the unused 0-byte src/product.ts dead file', () => {
    expect(existsSync(join(import.meta.dir, '../src/product.ts'))).toBe(false)
  })
})
