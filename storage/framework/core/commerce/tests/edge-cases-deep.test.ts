import type { OrderStatus } from '../src/orders/events'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { db } from '@stacksjs/database'
import { formatDate } from '@stacksjs/orm'
import {
  availableStock,
  confirmInventoryHold,
  createMemoryInventoryHoldStore,
  releaseExpiredHolds,
  releaseInventoryHold,
  reserveInventory,
  setInventoryHoldStore,
} from '../src/inventory-holds'
import {
  createCartRecoveryToken,
  dispatchAbandonedCartRecovery,
  findRecoverableCarts,
  verifyCartRecoveryToken,
} from '../src/orders/abandoned-cart'
import { canTransition, InvalidOrderTransitionError } from '../src/orders/events'
import { refundOrder, REFUNDS_SCHEMA_SQL } from '../src/orders/refund'
import { allocateRefund, refundTaxDelta } from '../src/refund-allocation'
import { breakdownFor, matchTaxRates, multiplierOf } from '../src/sales-tax'
import { refreshDatabase } from '../src/tests/setup'

const RECOVERY_SECRET = 'commerce-deep-edge-secret-key-32bytes!'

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

async function seedOrderWithPayment(opts: {
  status?: OrderStatus
  totalAmount?: number
  refundAmount?: number
  taxAmount?: number
  withPayment?: boolean
  items?: Array<{ productId: number, quantity: number, price: number }>
} = {}) {
  const now = formatDate(new Date())
  const totalAmount = opts.totalAmount ?? 5000
  await db.insertInto('orders').values({
    status: opts.status ?? 'PROCESSING',
    order_type: 'delivery',
    total_amount: totalAmount,
    created_at: now,
    updated_at: now,
  }).execute()
  const order = await db.selectFrom('orders').selectAll().orderBy('id', 'desc').executeTakeFirst() as { id: number }

  if (opts.withPayment !== false) {
    await db.insertInto('payments').values({
      order_id: order.id,
      transaction_id: `txn_${order.id}`,
      amount: totalAmount,
      method: 'creditCard',
      status: 'completed',
      refund_amount: opts.refundAmount ?? 0,
      created_at: now,
      updated_at: now,
    }).execute()
  }

  for (const item of opts.items ?? []) {
    await db.insertInto('order_items').values({
      order_id: order.id,
      product_id: item.productId,
      quantity: item.quantity,
      price: item.price,
      created_at: now,
      updated_at: now,
    }).execute()
  }

  return Number(order.id)
}

let productSeq = 1
async function seedProduct(name: string, inventoryCount: number): Promise<number> {
  const now = formatDate(new Date())
  await db.insertInto('products').values({
    name,
    slug: `deep-prod-${productSeq++}`,
    price: 1000,
    inventory_count: inventoryCount,
    is_available: true,
    preparation_time: 5,
    created_at: now,
    updated_at: now,
  }).execute()
  const row = await db.selectFrom('products').selectAll().orderBy('id', 'desc').executeTakeFirst() as { id: number }
  return Number(row.id)
}

describe('@stacksjs/commerce deep edge cases — sales-tax', () => {
  test('multiplierOf clamps zero, negative, non-finite, and malformed rates safely', () => {
    expect(multiplierOf(0)).toBe(0)
    expect(multiplierOf(-5)).toBe(0)
    expect(multiplierOf(-100)).toBe(0)
    expect(multiplierOf(100)).toBe(1)
    expect(multiplierOf('8.25')).toBeCloseTo(0.0825, 10)
    expect(multiplierOf(Number.NaN)).toBe(0)
    expect(multiplierOf(Number.POSITIVE_INFINITY)).toBe(0)
    expect(multiplierOf(Number.NEGATIVE_INFINITY)).toBe(0)
    expect(multiplierOf(null)).toBe(0)
    expect(multiplierOf(undefined)).toBe(0)
    expect(multiplierOf('not-a-rate')).toBe(0)
  })

  test('tax-inclusive mode preserves net + tax === gross across 0..5000 cents for single, multi, and compound rates', () => {
    const singleVat = [{ id: 1, code: 'vat', name: 'VAT', rate: 20 }]
    const multiRates = [
      { id: 1, code: 'state', name: 'State', rate: 6.25 },
      { id: 2, code: 'county', name: 'County', rate: 1.5 },
      { id: 3, code: 'city', name: 'City', rate: 0.875 },
    ]
    const compoundQuebec = [
      { id: 1, code: 'gst', name: 'GST', rate: 5, priority: 1 },
      { id: 2, code: 'qst', name: 'QST', rate: 9.975, compound: true, priority: 2 },
    ]

    for (let gross = 0; gross <= 5000; gross++) {
      const r1 = breakdownFor(gross, singleVat, { taxInclusive: true })
      expect(r1.net! + r1.tax).toBe(gross)
      expect(r1.gross).toBe(gross)
      expect(r1.components.reduce((s, c) => s + c.amount, 0)).toBe(r1.tax)

      const r2 = breakdownFor(gross, multiRates, { taxInclusive: true })
      expect(r2.net! + r2.tax).toBe(gross)
      expect(r2.components.reduce((s, c) => s + c.amount, 0)).toBe(r2.tax)

      const r3 = breakdownFor(gross, compoundQuebec, { taxInclusive: true })
      expect(r3.net! + r3.tax).toBe(gross)
      expect(r3.components.reduce((s, c) => s + c.amount, 0)).toBe(r3.tax)
    }
  })

  test('tax-inclusive multi-component negative rounding delta reconciles across multiple components', () => {
    // Regression test: 4 components of 1.2% on gross=45 cents -> net=43, targetTax=2,
    // each component rounds to 1 (sum=4, delta=-2), requiring reduction across 2 components.
    const fourSmall = [
      { id: 1, code: 'a', name: 'A', rate: 1.2 },
      { id: 2, code: 'b', name: 'B', rate: 1.2 },
      { id: 3, code: 'c', name: 'C', rate: 1.2 },
      { id: 4, code: 'd', name: 'D', rate: 1.2 },
    ]
    for (let gross = 0; gross <= 500; gross++) {
      const res = breakdownFor(gross, fourSmall, { taxInclusive: true })
      expect(res.net! + res.tax).toBe(gross)
      expect(res.components.reduce((s, c) => s + c.amount, 0)).toBe(res.tax)
      for (const c of res.components)
        expect(c.amount).toBeGreaterThanOrEqual(0)
    }
  })

  test('zero, negative, and 100% rates behave consistently in exclusive and inclusive modes', () => {
    const zero = breakdownFor(2500, [{ id: 1, code: 'z', name: 'Zero', rate: 0 }], { taxInclusive: true })
    expect(zero).toMatchObject({ net: 2500, tax: 0, gross: 2500 })

    const negExcl = breakdownFor(2500, [{ id: 1, code: 'n', name: 'Neg', rate: -15 }])
    expect(negExcl.tax).toBe(0)
    expect(negExcl.components[0]!.rate).toBe(0)

    const negIncl = breakdownFor(2500, [{ id: 1, code: 'n', name: 'Neg', rate: -100 }], { taxInclusive: true })
    expect(negIncl.net).toBe(2500)
    expect(negIncl.tax).toBe(0)
    expect(negIncl.net! + negIncl.tax).toBe(2500)

    const hundredExcl = breakdownFor(1234, [{ id: 1, code: 'full', name: '100%', rate: 100 }])
    expect(hundredExcl.tax).toBe(1234)

    const hundredIncl = breakdownFor(1001, [{ id: 1, code: 'full', name: '100%', rate: 100 }], { taxInclusive: true })
    expect(hundredIncl.net! + hundredIncl.tax).toBe(1001)
    expect(hundredIncl.net).toBe(501)
    expect(hundredIncl.tax).toBe(500)
  })

  test('compound taxes, priority sorting, partial exemptions, and postal prefix matching', () => {
    const rates = [
      { id: 2, code: 'qst', name: 'QST', rate: 10, compound: true, country: 'CA', region: 'QC', priority: 3 },
      { id: 1, code: 'gst', name: 'GST', rate: 5, exemptible: true, country: 'CA', region: '*', priority: 1 },
      { id: 3, code: 'local', name: 'Montreal Levy', rate: 2, country: 'CA', region: 'QC', postalPrefix: 'H2X', taxClass: 'standard', priority: 2 },
      { id: 4, code: 'grocery', name: 'Grocery Reduced', rate: 0, country: 'CA', region: 'QC', taxClass: 'groceries', priority: 2 },
    ]

    // Non-exempt Montreal buyer: GST (5% of 10000 = 500), local (2% of 10000 = 200), QST (10% of 10000 + 700 = 1070)
    const full = breakdownFor(10000, rates, { country: 'ca', state: 'qc', postalPrefix: 'h2x 1y4' })
    expect(full.components.map(c => c.code)).toEqual(['gst', 'local', 'qst'])
    expect(full.components.map(c => c.amount)).toEqual([500, 200, 1070])
    expect(full.tax).toBe(1770)

    // Exempt buyer: GST lifted, so QST compounds only on charged local levy (10000 + 200 = 10200 -> 1020)
    const exempt = breakdownFor(10000, rates, { country: 'CA', region: 'QC', postalPrefix: 'H2X1Y4', exempt: true })
    expect(exempt.components.find(c => c.code === 'gst')).toMatchObject({ amount: 0, exempted: true })
    expect(exempt.components.find(c => c.code === 'qst')).toMatchObject({ amount: 1020, compound: true })
    expect(exempt.exempted).toBe(500)
    expect(exempt.tax).toBe(1220)

    // Postal prefix mismatch excludes Montreal levy; missing buyer postal excludes postal-scoped rates
    expect(matchTaxRates(rates, { country: 'CA', region: 'QC', postalPrefix: 'G1R 4P5' }).map(r => r.code))
      .toEqual(['gst', 'qst'])
    expect(matchTaxRates(rates, { country: 'CA', region: 'QC' }).map(r => r.code))
      .toEqual(['gst', 'qst'])

    // Tax class filtering: groceries picks wildcard/empty-class rows + groceries, excludes standard-only local
    expect(matchTaxRates(rates, { country: 'CA', region: 'QC', postalPrefix: 'H2X', taxClass: 'groceries' }).map(r => r.code))
      .toEqual(['gst', 'grocery', 'qst'])

    // Options-level compound=true when no row declares compound
    const optComp = breakdownFor(10000, [
      { id: 1, code: 'a', name: 'A', rate: 10 },
      { id: 2, code: 'b', name: 'B', rate: 10 },
    ], { compound: true })
    expect(optComp.components.map(c => c.amount)).toEqual([1000, 1100])
    expect(optComp.components[1]!.compound).toBe(true)
  })
})

describe('@stacksjs/commerce deep edge cases — order state machine & refunds', () => {
  test('order state machine validates complete transition matrix', () => {
    const statuses: OrderStatus[] = [
      'PENDING',
      'PROCESSING',
      'SHIPPED',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
      'CANCELLED',
      'PARTIALLY_REFUNDED',
      'REFUNDED',
    ]

    const allowed: Record<OrderStatus, OrderStatus[]> = {
      PENDING: ['PENDING', 'PROCESSING', 'CANCELLED'],
      PROCESSING: ['PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY', 'CANCELLED', 'PARTIALLY_REFUNDED', 'REFUNDED'],
      SHIPPED: ['SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'PARTIALLY_REFUNDED', 'REFUNDED'],
      OUT_FOR_DELIVERY: ['OUT_FOR_DELIVERY', 'DELIVERED', 'SHIPPED', 'CANCELLED', 'PARTIALLY_REFUNDED', 'REFUNDED'],
      DELIVERED: ['DELIVERED', 'PARTIALLY_REFUNDED', 'REFUNDED'],
      CANCELLED: ['CANCELLED', 'PROCESSING'],
      PARTIALLY_REFUNDED: ['PARTIALLY_REFUNDED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'REFUNDED'],
      REFUNDED: ['REFUNDED'],
    }

    for (const from of statuses) {
      for (const to of statuses) {
        expect(canTransition(from, to)).toBe(allowed[from].includes(to))
      }
    }

    const err = new InvalidOrderTransitionError('REFUNDED', 'PROCESSING')
    expect(err.name).toBe('InvalidOrderTransitionError')
    expect(err.from).toBe('REFUNDED')
    expect(err.to).toBe('PROCESSING')
    expect(err.message).toContain('REFUNDED -> PROCESSING')
  })

  test('allocateRefund & refundTaxDelta boundary invariants', () => {
    // Cash exhausted first, spillover into account credit
    expect(allocateRefund(700, 500, 400)).toEqual({ cash: 500, credit: 200 })
    expect(allocateRefund(500, 500, 0)).toEqual({ cash: 500, credit: 0 })
    expect(allocateRefund(1, 0, 1)).toEqual({ cash: 0, credit: 1 })

    // Invalid amounts & over-refund rejected
    expect(() => allocateRefund(0, 500, 500)).toThrow()
    expect(() => allocateRefund(-10, 500, 500)).toThrow()
    expect(() => allocateRefund(1001, 500, 500)).toThrow()
    expect(() => allocateRefund(10.5, 500, 500)).toThrow()

    // Cumulative split tax deltas ALWAYS sum exactly to total order tax
    const total = 1000
    const tax = 83
    let before = 0
    let summedTax = 0
    for (const part of [100, 233, 333, 334]) {
      summedTax += refundTaxDelta(before, part, total, tax)
      before += part
    }
    expect(summedTax).toBe(tax)
    expect(refundTaxDelta(0, 0, 0, 0)).toBe(0)
    expect(() => refundTaxDelta(800, 201, 1000, 80)).toThrow()
  })

  test('refundOrder enforces input bounds, over-refund, invalid state transitions, and partial-to-full sequences', async () => {
    await expect(refundOrder({ orderId: 0 })).rejects.toThrow(RangeError)
    await expect(refundOrder({ orderId: -1 })).rejects.toThrow(RangeError)
    await expect(refundOrder({ orderId: 1.5 })).rejects.toThrow(RangeError)
    await expect(refundOrder({ orderId: 999999 })).rejects.toThrow('not found')

    // PENDING order cannot transition to REFUNDED or PARTIALLY_REFUNDED
    const pendingId = await seedOrderWithPayment({ status: 'PENDING', totalAmount: 2000 })
    await expect(refundOrder({ orderId: pendingId, amountCents: 500 })).rejects.toThrow(InvalidOrderTransitionError)

    // CANCELLED order cannot transition to REFUNDED
    const cancelledId = await seedOrderWithPayment({ status: 'CANCELLED', totalAmount: 2000 })
    await expect(refundOrder({ orderId: cancelledId })).rejects.toThrow(InvalidOrderTransitionError)

    // Multi-step partial refund -> over-refund rejected -> final partial completes full REFUNDED + restock
    const productId = await seedProduct('Widget', 10)
    const orderId = await seedOrderWithPayment({
      status: 'DELIVERED',
      totalAmount: 3000,
      items: [{ productId, quantity: 2, price: 1500 }],
    })

    await expect(refundOrder({ orderId, amountCents: 0 })).rejects.toThrow(RangeError)
    await expect(refundOrder({ orderId, amountCents: -100 })).rejects.toThrow(RangeError)
    await expect(refundOrder({ orderId, amountCents: 3001 })).rejects.toThrow('exceeds remaining refundable balance')

    const first = await refundOrder({
      orderId,
      amountCents: 1000,
      orderTaxCents: 240,
      reason: 'damaged item',
      idempotencyKey: 'ref-1',
    })
    expect(first.isFullRefund).toBe(false)
    expect(first.orderStatus).toBe('PARTIALLY_REFUNDED')
    expect(first.paymentStatus).toBe('partiallyRefunded')
    expect(first.remainingRefundableCents).toBe(2000)
    expect(first.taxDeltaCents).toBe(80)

    // Cannot exceed remaining 2000 cents
    await expect(refundOrder({ orderId, amountCents: 2001 })).rejects.toThrow('exceeds remaining refundable balance')

    // A gateway refusal leaves the balance as it was
    await expect(refundOrder({
      orderId,
      amountCents: 500,
      refundPayment: async () => {
        throw Object.assign(new Error('Stripe refused it'), { statusCode: 400 })
      },
    })).rejects.toThrow('Stripe refused it')

    // Remaining balance is still 2000 -> omit amountCents to refund full remaining balance & restock
    const second = await refundOrder({
      orderId,
      orderTaxCents: 240,
      restockItems: true,
      refundPayment: async ctx => ({ refundId: `re_${ctx.amountCents}` }),
    })
    expect(second.isFullRefund).toBe(true)
    expect(second.orderStatus).toBe('REFUNDED')
    expect(second.paymentStatus).toBe('refunded')
    expect(second.refundAmountCents).toBe(2000)
    expect(second.remainingRefundableCents).toBe(0)
    expect(second.providerRefundId).toBe('re_2000')
    expect(first.taxDeltaCents + second.taxDeltaCents).toBe(240)
    expect(second.restocked).toEqual([{ productId, quantity: 2 }])

    // Subsequent refund on fully refunded order is rejected
    await expect(refundOrder({ orderId, amountCents: 1 })).rejects.toThrow('no remaining refundable balance')
  })
})

describe('@stacksjs/commerce deep edge cases — abandoned carts & inventory holds', () => {
  test('cart recovery tokens enforce signing, tampering, expiry boundaries, and input validation', () => {
    const t0 = 1_700_000_000_000
    expect(() => createCartRecoveryToken(0, RECOVERY_SECRET)).toThrow(RangeError)
    expect(() => createCartRecoveryToken(-5, RECOVERY_SECRET)).toThrow(RangeError)
    expect(() => createCartRecoveryToken(1, RECOVERY_SECRET, 0)).toThrow(RangeError)
    expect(() => createCartRecoveryToken(1, RECOVERY_SECRET, -1)).toThrow(RangeError)
    expect(() => createCartRecoveryToken(1, '')).toThrow('signing secret is required')

    const token = createCartRecoveryToken(42, RECOVERY_SECRET, 2, t0)
    const exactExpiry = t0 + 2 * 60 * 60 * 1000

    // Valid right at exact expiry boundary (nowMs === exp)
    expect(verifyCartRecoveryToken(token, RECOVERY_SECRET, exactExpiry)).toEqual({
      valid: true,
      cartId: 42,
      issuedAt: t0,
      expiresAt: exactExpiry,
    })

    // Expired 1ms past expiry
    expect(verifyCartRecoveryToken(token, RECOVERY_SECRET, exactExpiry + 1)).toEqual({
      valid: false,
      reason: 'expired',
    })

    // Wrong secret, tampered payload, tampered signature, malformed tokens
    expect(verifyCartRecoveryToken(token, 'wrong-secret', t0)).toEqual({ valid: false, reason: 'invalid-signature' })
    const [enc, sig] = token.split('.')
    const flippedSig = `${sig!.slice(0, -1)}${sig!.endsWith('A') ? 'B' : 'A'}`
    expect(verifyCartRecoveryToken(`${enc}.${flippedSig}`, RECOVERY_SECRET, t0)).toEqual({ valid: false, reason: 'invalid-signature' })
    expect(verifyCartRecoveryToken('', RECOVERY_SECRET, t0)).toEqual({ valid: false, reason: 'malformed' })
    expect(verifyCartRecoveryToken('a.b.c', RECOVERY_SECRET, t0)).toEqual({ valid: false, reason: 'malformed' })
    expect(verifyCartRecoveryToken('onlyonepart', RECOVERY_SECRET, t0)).toEqual({ valid: false, reason: 'malformed' })
  })

  test('findRecoverableCarts & dispatchAbandonedCartRecovery filter statuses, age window, empty carts, and isolate callback failures', async () => {
    const now = new Date('2026-06-15T12:00:00.000Z')
    const minsAgo = (m: number) => formatDate(new Date(now.getTime() - m * 60_000))

    const insertCart = async (status: string, totalItems: number, updatedMinutesAgo: number) => {
      await db.insertInto('carts').values({
        status,
        total_items: totalItems,
        subtotal: totalItems * 1000,
        total: totalItems * 1000,
        currency: 'USD',
        expires_at: formatDate(new Date(now.getTime() + 7 * 24 * 60 * 60_000)),
        created_at: minsAgo(updatedMinutesAgo + 10),
        updated_at: minsAgo(updatedMinutesAgo),
      }).execute()
    }

    await insertCart('active', 2, 120) // eligible
    await insertCart('abandoned', 1, 90) // eligible
    await insertCart('active', 3, 15) // too recent (< 60 min)
    await insertCart('active', 1, 80 * 60) // too old (> 72 hours)
    await insertCart('active', 0, 120) // empty cart
    await insertCart('converted', 2, 120) // non-recoverable
    await insertCart('expired', 2, 120) // non-recoverable

    await expect(findRecoverableCarts({ olderThanMinutes: -1 })).rejects.toThrow(RangeError)
    await expect(findRecoverableCarts({ maxAgeHours: 0 })).rejects.toThrow(RangeError)

    const eligible = await findRecoverableCarts({ now, olderThanMinutes: 60, maxAgeHours: 72 })
    expect(eligible).toHaveLength(2)

    const includingEmpty = await findRecoverableCarts({ now, requireItems: false })
    expect(includingEmpty).toHaveLength(3)

    // Per-cart callback failure is captured without aborting remaining carts
    let callCount = 0
    const dispatchResult = await dispatchAbandonedCartRecovery({
      now,
      secret: RECOVERY_SECRET,
      onRecoverable: async ({ token }) => {
        callCount++
        expect(verifyCartRecoveryToken(token, RECOVERY_SECRET, now).valid).toBe(true)
        if (callCount === 1)
          throw new Error('SMTP bounce')
      },
    })
    expect(dispatchResult.scanned).toBe(2)
    expect(dispatchResult.dispatched).toBe(1)
    expect(dispatchResult.failed).toBe(1)
    expect(dispatchResult.results[0]).toMatchObject({ ok: false, error: 'SMTP bounce' })
    expect(dispatchResult.results[1]).toMatchObject({ ok: true })
  })

  test('inventory holds prevent concurrent oversell, handle exact expiry boundary, and sweep cleanly', async () => {
    const store = createMemoryInventoryHoldStore({ 101: 5 })
    const t0 = 1_700_000_000_000

    await expect(reserveInventory({ cartId: 'c', productId: 0, quantity: 1 }, { store })).rejects.toThrow(RangeError)
    await expect(reserveInventory({ cartId: 'c', productId: 101, quantity: 0 }, { store })).rejects.toThrow(RangeError)
    await expect(reserveInventory({ cartId: 'c', productId: 101, quantity: 1, ttlSeconds: 0 }, { store })).rejects.toThrow(RangeError)

    // Unknown product
    expect(await reserveInventory({ cartId: 'c', productId: 999, quantity: 1 }, { store, now: t0 }))
      .toEqual({ ok: false, reason: 'product-not-found', available: 0 })

    // 10 concurrent buyers trying to reserve 1 unit each when only 5 exist -> exactly 5 succeed
    const attempts = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        reserveInventory({ cartId: `cart-${idx}`, productId: 101, quantity: 1, ttlSeconds: 60 }, { store, now: t0 })),
    )
    const succeeded = attempts.filter(r => r.ok)
    const failed = attempts.filter(r => !r.ok)
    expect(succeeded).toHaveLength(5)
    expect(failed).toHaveLength(5)
    expect(await availableStock(101, { store, now: t0 })).toBe(0)

    // Confirm first hold with decrementStock: true
    const firstHoldId = succeeded[0]!.ok ? succeeded[0]!.hold.id : ''
    const confirmed = await confirmInventoryHold(firstHoldId, { store, now: t0 + 10_000, decrementStock: true })
    expect(confirmed.ok).toBe(true)
    expect(store.getStock(101)).toBe(4)

    // Double-confirm and release-after-confirm fail with invalid-status
    expect(await confirmInventoryHold(firstHoldId, { store, now: t0 + 11_000 }))
      .toEqual({ ok: false, reason: 'invalid-status', status: 'confirmed' })
    expect(await releaseInventoryHold(firstHoldId, { store, now: t0 + 11_000 }))
      .toEqual({ ok: false, reason: 'invalid-status', status: 'confirmed' })

    // Release second hold immediately returns unit to availableStock
    const secondHoldId = succeeded[1]!.ok ? succeeded[1]!.hold.id : ''
    const released = await releaseInventoryHold(secondHoldId, { store, now: t0 + 15_000 })
    expect(released.ok).toBe(true)
    expect(await availableStock(101, { store, now: t0 + 15_000 })).toBe(1)

    // At exact expiry timestamp (t0 + 60_000), remaining 3 active holds are expired
    const thirdHoldId = succeeded[2]!.ok ? succeeded[2]!.hold.id : ''
    expect(await confirmInventoryHold(thirdHoldId, { store, now: t0 + 60_000 }))
      .toEqual({ ok: false, reason: 'expired', status: 'expired' })

    // Sweep remaining 2 expired active holds
    const swept = await releaseExpiredHolds(t0 + 60_000, { store })
    expect(swept.released).toBe(2)
    expect(await availableStock(101, { store, now: t0 + 60_000 })).toBe(4)

    // Non-existent hold IDs
    expect(await confirmInventoryHold('missing-id', { store })).toEqual({ ok: false, reason: 'not-found' })
    expect(await releaseInventoryHold('missing-id', { store })).toEqual({ ok: false, reason: 'not-found' })
  })

  test('a hold cannot confirm with stock deduction if the store cannot deduct', async () => {
    const store = createMemoryInventoryHoldStore({ 1: 1 })
    delete store.decrementPhysicalStock
    const result = await reserveInventory({ cartId: 'a', productId: 1, quantity: 1 }, { store })
    if (!result.ok)
      throw new Error(result.reason)
    expect(await confirmInventoryHold(result.hold.id, { store, decrementStock: true }))
      .toEqual({ ok: false, reason: 'stock-decrement-failed' })
    expect(await availableStock(1, { store })).toBe(0)
    expect((await confirmInventoryHold(result.hold.id, { store })).ok).toBe(true)
  })

  test('a rejected stock deduction keeps the hold active for a retry', async () => {
    const store = createMemoryInventoryHoldStore({ 1: 1 })
    const result = await reserveInventory({ cartId: 'a', productId: 1, quantity: 1 }, { store })
    if (!result.ok)
      throw new Error(result.reason)
    const deduct = store.decrementPhysicalStock
    store.decrementPhysicalStock = async () => { throw new Error('stock unavailable') }
    await expect(confirmInventoryHold(result.hold.id, { store, decrementStock: true })).rejects.toThrow('stock unavailable')
    expect(await availableStock(1, { store })).toBe(0)
    store.decrementPhysicalStock = deduct
    expect((await confirmInventoryHold(result.hold.id, { store, decrementStock: true })).ok).toBe(true)
    expect(store.getStock(1)).toBe(0)
  })

  test('invalid hold clocks cannot bypass an existing reservation or expiry', async () => {
    const store = createMemoryInventoryHoldStore({ 1: 1 })
    const input = { cartId: 'a', productId: 1, quantity: 1 }
    const first = await reserveInventory(input, { store, now: 0 })
    if (!first.ok)
      throw new Error(first.reason)
    const invalid = { store, now: new Date(Number.NaN) }
    await expect(reserveInventory({ ...input, cartId: 'b' }, invalid)).rejects.toThrow(RangeError)
    await expect(confirmInventoryHold(first.hold.id, invalid)).rejects.toThrow(RangeError)
    expect(await availableStock(1, { store, now: 0 })).toBe(0)
  })

  test('non-finite physical stock cannot back inventory holds', async () => {
    const store = createMemoryInventoryHoldStore({ 1: Number.NaN })
    store.setStock(2, Number.POSITIVE_INFINITY)
    for (const productId of [1, 2]) {
      expect(await reserveInventory({ cartId: 'a', productId, quantity: 1 }, { store }))
        .toEqual({ ok: false, reason: 'insufficient-stock', available: 0 })
      expect(await availableStock(productId, { store })).toBe(0)
    }
  })

  test('a successful hold always has a representable future expiry', async () => {
    const store = createMemoryInventoryHoldStore({ 1: 1 })
    const input = { cartId: 'a', productId: 1, quantity: 1 }
    for (const ttlSeconds of [0.0001, Number.MAX_VALUE]) {
      await expect(reserveInventory({ ...input, ttlSeconds }, { store, now: 0 })).rejects.toThrow(RangeError)
    }
    const valid = await reserveInventory({ ...input, ttlSeconds: 0.001 }, { store, now: 0 })
    expect(valid).toMatchObject({ ok: true, hold: { expiresAt: 1 } })
  })
})
