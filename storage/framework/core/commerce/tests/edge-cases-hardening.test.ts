import type { DiscountLineInput, DiscountRule } from '../src/discounts/engine'
import { beforeEach, describe, expect, test } from 'bun:test'
import { db } from '@stacksjs/database'
import { formatDate } from '@stacksjs/orm'
import { applyDiscounts } from '../src/discounts/engine'
import { ruleFromCoupon, ruleFromDiscount } from '../src/discounts/rules'
import { updateBalance } from '../src/gift-cards/update'
import { evaluateMembershipPass, evaluateMerchantReferral, evaluatePunchCard, evaluateReferralReward } from '../src/loyalty'
import { calculateDistanceDeliveryFee, calculatePromoDiscount, orderLedgerShares, priceMarketplaceOrder } from '../src/marketplace-pricing'
import { decimalToMinor, minorToDecimal, moneyInputError, PriceFormatError, rescaleMinor } from '../src/money'
import { summarizeCartLines, summarizeMerchantCarts } from '../src/multi-cart'
import { getRateByWeightAndZone, resolveZoneForAddress } from '../src/shippings/shipping-rates/fetch'
import { allocateByWeight, allocateSequentialShares, splitEvenly } from '../src/splits'
import { refreshDatabase } from '../src/tests/setup'

const NOW = new Date('2026-06-15T12:00:00Z')
const makeLine = (id: number, productId: number, quantity: number, unitPrice: number, extra: Partial<DiscountLineInput> = {}): DiscountLineInput =>
  ({ id, productId, quantity, unitPrice, ...extra })

describe('@stacksjs/commerce hardening — coupons & discount engine', () => {
  test('rejects >100%, negative, NaN/Infinity discounts, invalid quantities, and overflowing subtotals', () => {
    const validLine = makeLine(1, 10, 2, 1000)

    expect(() => applyDiscounts({
      lines: [validLine],
      rules: [{ id: 'bad1', title: 'Over 100', effect: { type: 'percentage', percent: 101 } }],
      now: NOW,
    })).toThrow(TypeError)

    expect(() => applyDiscounts({
      lines: [validLine],
      rules: [{ id: 'bad2', title: 'Neg pct', effect: { type: 'percentage', percent: -5 } }],
      now: NOW,
    })).toThrow(TypeError)

    expect(() => applyDiscounts({
      lines: [validLine],
      rules: [{ id: 'bad3', title: 'NaN pct', effect: { type: 'percentage', percent: Number.NaN } }],
      now: NOW,
    })).toThrow(TypeError)

    expect(() => applyDiscounts({
      lines: [validLine],
      rules: [{ id: 'bad4', title: 'Neg fixed', effect: { type: 'fixed_amount', amount: -500 } }],
      now: NOW,
    })).toThrow(TypeError)

    for (const badQty of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => applyDiscounts({ lines: [makeLine(1, 10, badQty, 1000)], rules: [], now: NOW })).toThrow(TypeError)
    }

    // Overflowing subtotal (unitPrice * quantity > MAX_SAFE_INTEGER) rejected cleanly
    expect(() => applyDiscounts({
      lines: [makeLine(1, 10, 2, Number.MAX_SAFE_INTEGER)],
      rules: [],
      now: NOW,
    })).toThrow(RangeError)
  })

  test('fixed discounts exceeding subtotal never produce negative totals; enforces expiry, minimums, stacking, and free-shipping cap', () => {
    const hugeFixed: DiscountRule = {
      id: 'huge',
      title: '$500 off',
      code: 'HUGE500',
      effect: { type: 'fixed_amount', amount: 50_000 },
    }
    const perItemHuge: DiscountRule = {
      id: 'per-item',
      title: '$50 off each',
      code: 'EACH50',
      effect: { type: 'fixed_amount', amount: 5000, perItem: true },
      target: { productIds: [1] },
    }

    const r1 = applyDiscounts({ lines: [makeLine(1, 1, 2, 1200)], rules: [hugeFixed], codes: ['huge500'], shipping: 500, now: NOW })
    expect(r1.discountedSubtotal).toBe(0)
    expect(r1.orderDiscount).toBe(2400)
    expect(r1.total).toBe(500) // shipping untouched, merchandise never negative

    const r2 = applyDiscounts({ lines: [makeLine(1, 1, 2, 1200)], rules: [perItemHuge], codes: ['EACH50'], now: NOW })
    expect(r2.discountedSubtotal).toBe(0)
    expect(r2.total).toBe(0)

    // Availability & requirement rejections
    const expired = ruleFromCoupon({ id: 1, code: 'OLD', discount_type: 'percentage', discount_value: 20, end_date: '2026-06-14' })
    const future = ruleFromDiscount({ id: 2, title: 'Future', code: 'SOON', type: 'percentage', value: 10, starts_at: '2026-06-16 00:00:00' })
    const exhausted: DiscountRule = { id: 3, title: 'Used up', code: 'MAXED', effect: { type: 'percentage', percent: 15 }, usageLimit: 5, usageCount: 5 }
    const minReq: DiscountRule = { id: 4, title: 'Min $100', code: 'MIN100', effect: { type: 'percentage', percent: 10 }, minimumSubtotal: 10_000 }
    const freeShip: DiscountRule = { id: 5, title: 'Free Ship <= $10', code: 'SHIPFREE', effect: { type: 'free_shipping', maxShipping: 1000 } }

    const rejected = applyDiscounts({
      lines: [makeLine(1, 1, 1, 2000)],
      rules: [expired, future, exhausted, minReq, freeShip],
      codes: ['OLD', 'SOON', 'MAXED', 'MIN100', 'SHIPFREE', 'MISSING'],
      shipping: 1500, // exceeds maxShipping of 1000
      now: NOW,
    })
    expect(rejected.rejectedCodes).toEqual([
      { code: 'OLD', reason: 'expired' },
      { code: 'SOON', reason: 'inactive' },
      { code: 'MAXED', reason: 'exhausted' },
      { code: 'MISSING', reason: 'not-found' },
      { code: 'MIN100', reason: 'requirements-not-met' },
      { code: 'SHIPFREE', reason: 'no-eligible-items' },
    ])

    // Asymmetric combinesWith does NOT stack; mutual combinesWith DOES stack product + order + shipping
    const prod: DiscountRule = {
      id: 'p1',
      title: '20% off item',
      code: 'PROD20',
      effect: { type: 'percentage', percent: 20 },
      target: { productIds: [1] },
      combinesWith: { order: true, shipping: true },
    }
    const orderNoStack: DiscountRule = {
      id: 'o1',
      title: '10% off order',
      code: 'ORD10',
      effect: { type: 'percentage', percent: 10 },
      combinesWith: { product: false },
    }
    const asym = applyDiscounts({ lines: [makeLine(1, 1, 1, 1000)], rules: [prod, orderNoStack], codes: ['PROD20', 'ORD10'], now: NOW })
    expect(asym.applied.map(a => a.code)).toEqual(['PROD20'])
    expect(asym.rejectedCodes).toEqual([{ code: 'ORD10', reason: 'not-combinable' }])

    const orderStack: DiscountRule = { ...orderNoStack, combinesWith: { product: true, shipping: true } }
    const shipStack: DiscountRule = { id: 's1', title: 'Free ship', code: 'FREE', effect: { type: 'free_shipping' }, combinesWith: { product: true, order: true } }
    const stacked = applyDiscounts({ lines: [makeLine(1, 1, 1, 1000)], rules: [prod, orderStack, shipStack], codes: ['PROD20', 'ORD10', 'FREE'], shipping: 500, now: NOW })
    expect(stacked.productDiscount).toBe(200)
    expect(stacked.orderDiscount).toBe(80) // 10% of remaining 800
    expect(stacked.shippingDiscount).toBe(500)
    expect(stacked.total).toBe(720)
  })
})

describe('@stacksjs/commerce hardening — money, multi-cart & exact splits', () => {
  test('decimalToMinor avoids IEEE 754 rounding drift, handles 0/2/3-decimal currencies, and rejects malformed inputs', () => {
    // IEEE 754 `Math.round(1.005 * 100)` === 100, BigInt decimalToMinor gives exact 101
    expect(decimalToMinor('1.005', 2)).toBe(101)
    expect(decimalToMinor('19.99', 2)).toBe(1999)
    expect(decimalToMinor('1500', 0)).toBe(1500)
    expect(decimalToMinor('1.234', 3)).toBe(1234)
    expect(minorToDecimal(1234, 3)).toBe('1.234')
    expect(rescaleMinor('20', 0, 2)).toBe(2000)

    for (const bad of ['1,000.00', '-5.00', '1e5', 'abc', '99999999999999999999']) {
      expect(() => decimalToMinor(bad, 2)).toThrow(PriceFormatError)
    }
    expect(moneyInputError('19.999', 'USD')).toContain('at most 2 decimal places')
    expect(moneyInputError('10.5', 'JPY')).toContain('no decimal places')
  })

  test('multi-cart ignores NaN/Infinity/negative quantities without poisoning totals and prunes expired carts', () => {
    const now = 1_700_000_000_000
    const summaries = summarizeMerchantCarts([
      {
        slug: 'bistro',
        savedAt: now - 1000,
        lines: [
          { productId: 1, name: 'Burger', quantity: 2, unitCents: 1200, modifierDeltaCents: -5000 }, // clamped at 0
          { productId: 2, name: 'Fries', quantity: Number.NaN, unitCents: 500 },
          { productId: 3, name: 'Soda', quantity: Number.POSITIVE_INFINITY, unitCents: 300 },
          { productId: 4, name: 'Pie', quantity: -3, unitCents: 600 },
          { productId: 5, name: 'Salad', quantity: 1, unitCents: 800, modifierDeltaCents: Number.NaN },
        ],
      },
      {
        slug: 'expired-shop',
        savedAt: now - 48 * 60 * 60 * 1000,
        lines: [{ productId: 1, name: 'Old', quantity: 1, unitCents: 500 }],
      },
      {
        slug: 'only-nan',
        savedAt: now - 1000,
        lines: [{ productId: 1, name: 'Ghost', quantity: Number.NaN, unitCents: 500 }],
      },
    ], { nowMs: now })

    expect(summaries).toHaveLength(1)
    expect(summaries[0]!.slug).toBe('bistro')
    expect(summaries[0]!.itemCount).toBe(3)
    expect(summaries[0]!.subtotalCents).toBe(800)
    expect(summarizeCartLines([{ productId: 1, name: 'Soup', quantity: Number.NaN, unitCents: 500 }], Number.NaN)).toBe('')
  })

  test('splits reject negative amounts, fractional target indices, and negative-balance zero-share bypasses', () => {
    expect(splitEvenly(-100, 3)).toEqual([])
    expect(splitEvenly(Number.NaN, 2)).toEqual([])
    expect(splitEvenly(100, 1.5)).toEqual([])
    expect(allocateByWeight(100, [0, 0])).toBeNull()
    expect(allocateByWeight(-10, [1, 1])).toBeNull()
    expect(allocateByWeight(100, [1, -1])).toBeNull()

    // Negative balance with 0 share must be rejected
    expect(allocateSequentialShares([{ id: 'a', cents: -50 }, { id: 'b', cents: 50 }], [0], 0)).toBeNull()
    expect(allocateSequentialShares([{ id: 'a', cents: 50 }, { id: 'b', cents: 50 }], [100], 0.5)).toBeNull()
    expect(allocateSequentialShares([{ id: 'a', cents: 50 }, { id: 'b', cents: 50 }], [60, 40], 0))
      .toEqual([{ id: 'a', cents: 30 }, { id: 'b', cents: 30 }])
  })
})

describe('@stacksjs/commerce hardening — loyalty & marketplace pricing', () => {
  test('loyalty evaluators guard NaN/negative inputs and enforce expiry, caps, and self-referral bans', () => {
    const expiredCard = evaluatePunchCard({
      currentStamps: 5,
      targetStamps: 5,
      rewardCents: 500,
      expiresAfterDays: 30,
      lastStampAt: '2026-01-01T00:00:00Z',
      now: NOW,
    }, 2000)
    expect(expiredCard.expired).toBe(true)
    expect(expiredCard.currentStamps).toBe(0)
    expect(expiredCard.canRedeem).toBe(false)

    // NaN subtotal must not produce NaN discount or qualify
    const nanCard = evaluatePunchCard({ currentStamps: 5, targetStamps: 5, rewardCents: 500, minimumOrderCents: 1000 }, Number.NaN)
    expect(nanCard.canRedeem).toBe(false)
    expect(nanCard.rewardCents).toBe(0)

    // Negative/NaN platform fee or NaN subtotal in membership pass fails closed
    const badPass = evaluateMembershipPass({
      subtotalCents: 2000,
      platformFeePercent: -10,
      pass: { active: true, waiveServiceFee: true },
    })
    expect(badPass.serviceFeeWaivedCents).toBe(0)
    expect(badPass.totalSavingsCents).toBe(0)

    const nanPass = evaluateMembershipPass({
      subtotalCents: Number.NaN,
      platformFeePercent: 10,
      pass: { active: true, waiveServiceFee: true, minimumSubtotalCents: 1000 },
    })
    expect(nanPass.totalSavingsCents).toBe(0)

    // NaN order subtotal MUST NOT qualify for customer or merchant referral bonuses
    expect(evaluateReferralReward({
      referrerCustomerId: 1,
      refereeCustomerId: 2,
      refereePriorCompletedOrders: 0,
      orderSubtotalCents: Number.NaN,
      config: { referrerCreditCents: 500, refereeCreditCents: 500, minimumFirstOrderCents: 1500 },
    })).toMatchObject({ eligible: false, reason: 'below_minimum' })

    expect(evaluateMerchantReferral({
      referrerBusinessId: 1,
      referredBusinessId: 2,
      alreadyQualified: false,
      firstOrderSubtotalCents: Number.NaN,
      config: { referrerBonusCents: 5000, refereeBonusCents: 5000, minimumFirstOrderCents: 1000 },
    })).toMatchObject({ qualified: false, reason: 'below_minimum' })
  })

  test('marketplace pricing rejects Infinity/NaN discounts, avoids -100% inclusive tax div-by-zero, and conserves ledger shares', () => {
    expect(calculatePromoDiscount(2000, { type: 'fixed_amount', value: Number.POSITIVE_INFINITY })).toBe(0)
    expect(calculatePromoDiscount(2000, { type: 'percentage', value: Number.POSITIVE_INFINITY })).toBe(0)
    expect(calculatePromoDiscount(Number.NaN, { type: 'percentage', value: 50 })).toBe(0)
    expect(calculatePromoDiscount(2000, { type: 'fixed_amount', value: 9999 })).toBe(2000)
    expect(calculateDistanceDeliveryFee(Number.NaN)).toBe(299)

    // -100% inclusive tax rate previously caused 1 + (-100/100) = 0 -> division by zero (-Infinity/NaN)
    const pricing = priceMarketplaceOrder({
      lines: [{ productId: 1, name: 'Meal', unitPriceCents: 2000, quantity: 1, modifiers: [] }],
      fulfilment: 'delivery',
      distanceMeters: 2000,
      taxRatePercent: -100,
      taxMode: 'inclusive',
      platformFeePercent: -5,
      tipCents: Number.NaN,
      storeTipCents: -100,
    })
    expect(Number.isFinite(pricing.taxCents)).toBe(true)
    expect(pricing.taxCents).toBe(0)
    expect(pricing.serviceFeeCents).toBe(0)
    expect(pricing.tipCents).toBe(0)
    expect(pricing.storeTipCents).toBe(0)
    expect(pricing.totalCents).toBe(pricing.subtotalCents + pricing.deliveryFeeCents)

    // Ledger shares sum to totalCents in both inclusive and exclusive modes
    const excl = priceMarketplaceOrder({
      lines: [{ productId: 1, name: 'Meal', unitPriceCents: 3000, quantity: 2, modifiers: [] }],
      fulfilment: 'delivery',
      distanceMeters: 3000,
      taxRatePercent: 8.5,
      taxMode: 'exclusive',
      platformFeePercent: 10,
      tipCents: 400,
      storeTipCents: 200,
      discount: { type: 'percentage', value: 15, maxCents: 800 },
    })
    expect(orderLedgerShares(excl).reduce((s, r) => s + r.cents, 0)).toBe(excl.totalCents)
  })
})

describe('@stacksjs/commerce hardening — gift cards & shipping zone resolution', () => {
  beforeEach(async () => {
    await refreshDatabase()
  })

  test('gift card updateBalance prevents over-redemption, enforces reloadable/expiry/NaN guards, and blocks concurrent double-spend', async () => {
    const now = formatDate(new Date())
    const future = formatDate(new Date(Date.now() + 86_400_000))
    const past = formatDate(new Date(Date.now() - 86_400_000))

    await db.insertInto('gift_cards').values({
      code: 'GC-HARDEN-1',
      initial_balance: 1000,
      current_balance: 1000,
      currency: 'USD',
      status: 'ACTIVE',
      is_active: true,
      is_reloadable: false,
      expiry_date: future,
      created_at: now,
      updated_at: now,
    } as never).execute()
    const card = await db.selectFrom('gift_cards').where('code', '=', 'GC-HARDEN-1').selectAll().executeTakeFirst() as { id: number }

    // Non-finite amounts rejected
    await expect(updateBalance(card.id, Number.NaN)).rejects.toThrow('finite number')
    await expect(updateBalance(card.id, Number.NEGATIVE_INFINITY)).rejects.toThrow('finite number')

    // Over-redemption rejected; balance untouched
    await expect(updateBalance(card.id, -1001)).rejects.toThrow('Insufficient gift card balance')

    // Two concurrent $6 redemptions on a $10 card: exactly ONE succeeds and balance stays >= 0
    const results = await Promise.allSettled([
      updateBalance(card.id, -600),
      updateBalance(card.id, -600),
    ])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(r => r.status === 'rejected')).toHaveLength(1)

    // Draining remaining $4 transitions card to USED; non-reloadable card refuses reload
    const drained = await updateBalance(card.id, -400)
    expect(Number(drained?.current_balance)).toBe(0)
    expect(drained?.status).toBe('USED')
    await expect(updateBalance(card.id, 500)).rejects.toThrow('not reloadable')

    // Expired card refuses redemption
    await db.insertInto('gift_cards').values({
      code: 'GC-EXPIRED',
      initial_balance: 500,
      current_balance: 500,
      currency: 'USD',
      status: 'ACTIVE',
      is_active: true,
      is_reloadable: true,
      expiry_date: past,
      created_at: now,
      updated_at: now,
    } as never).execute()
    const expiredCard = await db.selectFrom('gift_cards').where('code', '=', 'GC-EXPIRED').selectAll().executeTakeFirst() as { id: number }
    await expect(updateBalance(expiredCard.id, -100)).rejects.toThrow('expired')
  })

  test('shipping zone resolution blocks LIKE wildcard injection, substring country false-matches, and out-of-region matches', async () => {
    const now = formatDate(new Date())

    await db.insertInto('shipping_zones').values({
      name: 'Australia & Russia',
      countries: 'AUS,RUS',
      status: 'active',
      created_at: now,
      updated_at: now,
    } as never).execute()

    await db.insertInto('shipping_zones').values({
      name: 'NY Only',
      countries: 'US',
      regions: 'NY',
      status: 'active',
      created_at: now,
      updated_at: now,
    } as never).execute()

    await db.insertInto('shipping_zones').values({
      name: 'Manhattan Postal',
      countries: 'US',
      regions: 'NY',
      postal_codes: '10001,10002',
      status: 'active',
      created_at: now,
      updated_at: now,
    } as never).execute()

    const zones = await db.selectFrom('shipping_zones').selectAll().execute() as Array<{ id: number, name: string }>
    const nyZoneId = zones.find(z => z.name === 'NY Only')!.id
    const manhattanId = zones.find(z => z.name === 'Manhattan Postal')!.id

    // SQL LIKE wildcard `%` must NOT match anything
    expect(await resolveZoneForAddress({ countryCode: '%' })).toBeNull()

    // `US` in California must NOT match `AUS,RUS` (substring bug) and must NOT match `NY Only` (region restriction)
    expect(await resolveZoneForAddress({ countryCode: 'US', region: 'CA' })).toBeNull()

    // `US` in NY outside 10001/10002 matches NY Only (score 2), not Manhattan Postal
    expect(await resolveZoneForAddress({ countryCode: 'US', region: 'NY', postalCode: '12201' })).toBe(nyZoneId)

    // `US` in NY 10001 matches most-specific Manhattan Postal (score 3)
    expect(await resolveZoneForAddress({ countryCode: 'US', region: 'NY', postalCode: '10001' })).toBe(manhattanId)

    // Negative / NaN weight returns undefined cleanly
    expect(await getRateByWeightAndZone(-1, nyZoneId)).toBeUndefined()
    expect(await getRateByWeightAndZone(Number.NaN, nyZoneId)).toBeUndefined()
  })
})
