import { beforeEach, describe, expect, test } from 'bun:test'
import { db } from '@stacksjs/database/runtime'
import { formatDate } from '@stacksjs/orm'
import {
  availableStock,
  confirmInventoryHold,
  createDatabaseInventoryHoldStore,
  createMemoryInventoryHoldStore,
  discounts,
  INVENTORY_HOLDS_SCHEMA_SQL,
  marketplaceLineTotalCents,
  orders,
  priceMarketplaceOrder,
  REFUNDS_SCHEMA_SQL,
  refundOrder,
  releaseExpiredHolds,
  reserveInventory,
} from '../src/index'
import { refreshDatabase } from '../src/tests/setup'

async function resetTables() {
  // Share the model-derived tables with the rest of the commerce suite.
  // Only the two feature-owned tables need a separate reset.
  await refreshDatabase()
  await db.unsafe(REFUNDS_SCHEMA_SQL).execute()
  await db.unsafe(INVENTORY_HOLDS_SCHEMA_SQL).execute()
  await db.unsafe('DELETE FROM refunds').execute()
  await db.unsafe('DELETE FROM inventory_holds').execute()
}

describe('commerce security, accuracy & concurrency hardening', () => {
  beforeEach(async () => {
    await resetTables()
  })

  test('a product whose stock is not tracked can always be reserved, sold and restocked', async () => {
    await db.insertInto('products').values({ name: 'Seat', slug: 'seat', price: 1000, preparation_time: 1 }).execute()
    const { id } = await db.selectFrom('products').selectAll().orderBy('id', 'desc').executeTakeFirst() as { id: number }
    const store = createDatabaseInventoryHoldStore()

    expect(await availableStock(id, { store })).toBe(Number.POSITIVE_INFINITY)
    const held = await reserveInventory({ cartId: 'c', productId: id, quantity: 500 }, { store })
    if (!held.ok)
      throw new Error(held.reason)
    expect((await confirmInventoryHold(held.hold.id, { store, decrementStock: true })).ok).toBe(true)

    const placed = await orders.placeOrder({
      order: { status: 'PROCESSING', order_type: 'pickup', total_amount: 1000 } as never,
      items: [{ productId: id, quantity: 1, price: 1000 }],
      inventory: [{ id, delta: -1 }],
    })
    expect(placed.ok).toBe(true)
    const product = await db.selectFrom('products').where('id', '=', id).selectAll().executeTakeFirst() as { inventory_count: number | null }
    expect(product.inventory_count).toBeNull()
    expect(await availableStock(999_999, { store })).toBeNull()
  })

  test('100x sales tax fix: fetchTaxRate uses multiplierOf (rate / 100), filters active status, and validates/rounds discount & shipping', async () => {
    const now = formatDate(new Date())
    await db.insertInto('products').values({ name: 'Jacket', slug: 'jacket', price: 10000, preparation_time: 1, inventory_count: 10, created_at: now }).execute()
    const prod = await db.selectFrom('products').selectAll().orderBy('id', 'desc').executeTakeFirst() as { id: number }

    // 8.75% sales tax stored as 8.75 (NOT 0.0875!)
    await db.insertInto('tax_rates').values({ type: 'Sales Tax', country: 'United States', region: 'North America', name: 'CA Sales Tax', rate: 8.75, status: 'active', created_at: now }).execute()
    const activeRate = await db.selectFrom('tax_rates').selectAll().orderBy('id', 'desc').executeTakeFirst() as { id: number }

    // Inactive rate must NOT be applied
    await db.insertInto('tax_rates').values({ type: 'Sales Tax', country: 'United States', region: 'North America', name: 'Retired Tax', rate: 25, status: 'inactive', created_at: now }).execute()
    const inactiveRate = await db.selectFrom('tax_rates').selectAll().orderBy('id', 'desc').executeTakeFirst() as { id: number }

    const res = await orders.recomputeOrderTotals({
      items: [{ productId: Number(prod.id), quantity: 1 }],
      taxRateId: Number(activeRate.id),
      discountCents: 100.4,
      shippingCents: 499.6,
    })
    expect(res.discountCents).toBe(100)
    expect(res.shippingCents).toBe(500)
    // Taxable = 10000 - 100 = 9900; 8.75% of 9900 = 866.25 -> 866 cents (NOT 86,625!)
    expect(res.taxCents).toBe(866)
    expect(res.totalCents).toBe(9900 + 866 + 500)

    const inactiveRes = await orders.recomputeOrderTotals({
      items: [{ productId: Number(prod.id), quantity: 1 }],
      taxRateId: Number(inactiveRate.id),
    })
    expect(inactiveRes.taxCents).toBe(0)

    // Negative / NaN discount or shipping rejected
    await expect(orders.recomputeOrderTotals({
      items: [{ productId: Number(prod.id), quantity: 1 }],
      discountCents: -50,
    })).rejects.toThrow(/discountCents/)
    await expect(orders.recomputeOrderTotals({
      items: [{ productId: Number(prod.id), quantity: 1 }],
      shippingCents: Number.NaN,
    })).rejects.toThrow(/shippingCents/)
  })

  test('TOCTOU double-refund & double-restock fix: atomic reservation, idempotency_key dedupe, and gateway failure rollback', async () => {
    expect(REFUNDS_SCHEMA_SQL).toContain('UNIQUE (idempotency_key)')

    const now = formatDate(new Date())
    await db.insertInto('products').values({ name: 'Camera', slug: 'camera', price: 5000, preparation_time: 1, inventory_count: 10, created_at: now }).execute()
    const prod = await db.selectFrom('products').selectAll().orderBy('id', 'desc').executeTakeFirst() as { id: number }

    await db.insertInto('orders').values({ order_type: 'delivery', status: 'DELIVERED', total_amount: 5000, tax_amount: 400, created_at: now }).execute()
    const ord = await db.selectFrom('orders').selectAll().orderBy('id', 'desc').executeTakeFirst() as { id: number }

    await db.insertInto('payments').values({
      order_id: Number(ord.id),
      amount: 5000,
      refund_amount: 0,
      status: 'succeeded',
      method: 'creditCard',
      transaction_id: 'pi_double_test',
      created_at: now,
    }).execute()
    await db.insertInto('order_items').values({ order_id: Number(ord.id), product_id: Number(prod.id), quantity: 1, price: 5000 }).execute()

    // 1. A refusal must release reserved refund_amount and mark refund row failed
    await expect(refundOrder({
      orderId: Number(ord.id),
      amountCents: 5000,
      idempotencyKey: 'idem-fail-1',
      restockItems: true,
      refundPayment: async () => {
        throw Object.assign(new Error('Stripe refused it'), { statusCode: 402 })
      },
    })).rejects.toThrow('Stripe refused it')

    const payAfterFail = await db.selectFrom('payments').where('order_id', '=', Number(ord.id)).selectAll().executeTakeFirst() as { refund_amount: number }
    expect(Number(payAfterFail.refund_amount)).toBe(0)
    const prodAfterFail = await db.selectFrom('products').where('id', '=', Number(prod.id)).selectAll().executeTakeFirst() as { inventory_count: number }
    expect(Number(prodAfterFail.inventory_count)).toBe(10)

    // 2. Two concurrent full refunds racing on the same order — ONLY ONE may succeed!
    let gatewayCalls = 0
    const [r1, r2] = await Promise.allSettled([
      refundOrder({
        orderId: Number(ord.id),
        amountCents: 5000,
        idempotencyKey: 'idem-race-a',
        restockItems: true,
        refundPayment: async () => {
          gatewayCalls++
          await Bun.sleep(20)
          return { refundId: 're_win', status: 'succeeded' }
        },
      }),
      refundOrder({
        orderId: Number(ord.id),
        amountCents: 5000,
        idempotencyKey: 'idem-race-b',
        restockItems: true,
        refundPayment: async () => {
          gatewayCalls++
          await Bun.sleep(20)
          return { refundId: 're_lose', status: 'succeeded' }
        },
      }),
    ])

    const fulfilled = [r1, r2].filter(r => r.status === 'fulfilled')
    const rejected = [r1, r2].filter(r => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(gatewayCalls).toBe(1)

    // Inventory restocked ONCE (10 -> 11, NEVER 12!)
    const prodAfterRace = await db.selectFrom('products').where('id', '=', Number(prod.id)).selectAll().executeTakeFirst() as { inventory_count: number }
    expect(Number(prodAfterRace.inventory_count)).toBe(11)

    // 3. Replaying with the winning idempotency key returns idempotently without re-calling gateway
    const winnerKey = r1.status === 'fulfilled' ? 'idem-race-a' : 'idem-race-b'
    const replay = await refundOrder({
      orderId: Number(ord.id),
      amountCents: 5000,
      idempotencyKey: winnerKey,
      restockItems: true,
      refundPayment: async () => {
        gatewayCalls++
        return { refundId: 're_should_not_run', status: 'succeeded' }
      },
    })
    expect(replay.providerRefundId).toBe('re_win')
    expect(gatewayCalls).toBe(1)
  })

  test('inventory holds: BIGINT schema, conditional updateHoldStatus, no double-decrement, and releaseExpiredHolds never clobbers confirmed holds', async () => {
    expect(INVENTORY_HOLDS_SCHEMA_SQL).toContain('expires_at BIGINT NOT NULL')
    expect(INVENTORY_HOLDS_SCHEMA_SQL).toContain('created_at BIGINT NOT NULL')
    expect(INVENTORY_HOLDS_SCHEMA_SQL).toContain('updated_at BIGINT NOT NULL')

    const now = formatDate(new Date())
    await db.insertInto('products').values({ name: 'GPU', slug: 'gpu', price: 80000, preparation_time: 1, inventory_count: 5, created_at: now }).execute()
    const prod = await db.selectFrom('products').selectAll().orderBy('id', 'desc').executeTakeFirst() as { id: number }
    const prodId = Number(prod.id)

    const store = createDatabaseInventoryHoldStore()
    const t0 = Date.now()
    const reserved = await reserveInventory({ cartId: 'cart-1', productId: prodId, quantity: 2, ttlSeconds: 60 }, { store, now: t0 })
    expect(reserved.ok).toBe(true)
    if (!reserved.ok) return

    // Concurrent confirms cannot double-decrement physical stock
    const [c1, c2] = await Promise.all([
      confirmInventoryHold(reserved.hold.id, { store, decrementStock: true, now: t0 + 1000 }),
      confirmInventoryHold(reserved.hold.id, { store, decrementStock: true, now: t0 + 1000 }),
    ])
    expect([c1.ok, c2.ok].filter(Boolean)).toHaveLength(1)

    const prodAfterConfirm = await db.selectFrom('products').where('id', '=', prodId).select(['inventory_count']).executeTakeFirst() as { inventory_count: number }
    expect(Number(prodAfterConfirm.inventory_count)).toBe(3) // 5 - 2 = 3, NEVER 1!

    // Sweep after original expiresAt must NEVER clobber confirmed hold back to 'expired'
    const sweep = await releaseExpiredHolds(t0 + 120_000, { store })
    expect(sweep.holdIds).not.toContain(reserved.hold.id)
    const holdAfterSweep = await store.getHold(reserved.hold.id)
    expect(holdAfterSweep?.status).toBe('confirmed')

    // Conditional updateHoldStatus returns false on already-confirmed hold (memory store too)
    const mem = createMemoryInventoryHoldStore({ 1: 5 })
    const memRes = await reserveInventory({ cartId: 'c1', productId: 1, quantity: 1, ttlSeconds: 60 }, { store: mem, now: t0 })
    expect(memRes.ok).toBe(true)
    if (memRes.ok) {
      expect(await mem.updateHoldStatus(memRes.hold.id, 'confirmed', t0 + 1)).toBe(true)
      expect(await mem.updateHoldStatus(memRes.hold.id, 'expired', t0 + 100_000)).toBe(false)
    }
  })

  test('marketplace pricing rejects negative quantity, negative unit price, negative modifier quantity, and negative effective unit price', () => {
    const baseLine = { productId: 1, name: 'Burger', unitPriceCents: 1000, quantity: 1, modifiers: [] }

    expect(() => marketplaceLineTotalCents({ ...baseLine, quantity: 0 })).toThrow(RangeError)
    expect(() => marketplaceLineTotalCents({ ...baseLine, quantity: -3 })).toThrow(RangeError)
    expect(() => marketplaceLineTotalCents({ ...baseLine, quantity: 1.5 })).toThrow(RangeError)
    expect(() => marketplaceLineTotalCents({ ...baseLine, unitPriceCents: -100 })).toThrow(RangeError)
    expect(() => marketplaceLineTotalCents({
      ...baseLine,
      modifiers: [{ modifierId: 1, groupName: 'Extras', name: 'Cheese', priceDeltaCents: 200, quantity: -1 }],
    })).toThrow(RangeError)
    // Negative modifier delta exceeding unitPriceCents -> negative effective unit price exploit!
    expect(() => marketplaceLineTotalCents({
      ...baseLine,
      modifiers: [{ modifierId: 2, groupName: 'Promo', name: 'Negative', priceDeltaCents: -1500, quantity: 1 }],
    })).toThrow(RangeError)

    // Legitimate negative delta that keeps effective unit price >= 0 is allowed
    const priced = priceMarketplaceOrder({
      lines: [{
        ...baseLine,
        modifiers: [{ modifierId: 3, groupName: 'Opts', name: 'No bun', priceDeltaCents: -200, quantity: 1 }],
      }],
      fulfilment: 'pickup',
      taxRatePercent: 10,
      taxMode: 'exclusive',
      platformFeePercent: 5,
    })
    expect(priced.subtotalCents).toBe(800)
  })

  test('redeemApplied rolls back earlier discount/coupon usage_count increments when a later stacked rule fails', async () => {
    const now = formatDate(new Date())
    await db.insertInto('discounts').values({
      uuid: 'disc-1',
      title: '10% Off',
      code: 'SAVE10',
      type: 'percentage',
      value: 10,
      usage_limit: 5,
      usage_count: 0,
      is_active: 1,
      created_at: now,
    }).execute()
    const d1 = await db.selectFrom('discounts').where('uuid', '=', 'disc-1').selectAll().executeTakeFirst() as { id: number }

    // Second coupon is already at its usage_limit (1 of 1 used)
    await db.insertInto('coupons').values({
      code: 'EXHAUSTED',
      discount_type: 'fixed_amount',
      discount_value: 500,
      usage_limit: 1,
      usage_count: 1,
      is_active: 1,
      created_at: now,
    }).execute()
    const c1 = await db.selectFrom('coupons').where('code', '=', 'EXHAUSTED').selectAll().executeTakeFirst() as { id: number }

    const outcomes = await discounts.redeemApplied([
      { ruleId: `discount:${d1.id}` },
      { ruleId: `coupon:${c1.id}` },
    ])

    expect(outcomes[0]!.ok).toBe(true)
    expect(outcomes[1]!.ok).toBe(false)

    // Crucial: because the stacked redemption ran inside one transaction and rolled back,
    // the first discount's usage_count MUST remain 0 (not leaked to 1)!
    const d1After = await db.selectFrom('discounts').where('id', '=', Number(d1.id)).select(['usage_count']).executeTakeFirst() as { usage_count: number }
    expect(Number(d1After.usage_count)).toBe(0)
  })
})
