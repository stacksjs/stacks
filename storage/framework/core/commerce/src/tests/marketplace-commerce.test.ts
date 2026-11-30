import { describe, expect, it } from 'bun:test'
import {
  allocateByWeight,
  allocateSequentialShares,
  arrivalWindow,
  boundingBox,
  calculateDistanceDeliveryFee,
  calculatePromoDiscount,
  distanceInMeters,
  evaluatePromoEligibility,
  firstEstimateMinutes,
  formatDistance,
  formatMinuteOfDay,
  isWithinRadius,
  normalizePromoCode,
  openStatus,
  orderLedgerShares,
  overnightClose,
  priceMarketplaceOrder,
  splitEvenly,
  waitLabel,
} from '../index'

describe('marketplace pricing and ledger conservation', () => {
  const sampleLine = {
    productId: 1,
    name: 'Cacio e Pepe',
    unitPriceCents: 1900,
    quantity: 2,
    modifiers: [{ modifierId: 5, groupName: 'Add-ons', name: 'Extra Pecorino', priceDeltaCents: 250, quantity: 1 }],
  }

  it('conserves every cent in exclusive tax mode across business, courier, platform, and tax', () => {
    const priced = priceMarketplaceOrder({
      lines: [sampleLine],
      fulfilment: 'delivery',
      distanceMeters: 2500,
      taxRatePercent: 9.5,
      taxMode: 'exclusive',
      platformFeePercent: 8,
      tipCents: 500,
      storeTipCents: 200,
      deliverySpeed: 'priority',
      discount: { type: 'percentage', value: 10, maxCents: 500 },
    })

    expect(priced.subtotalCents).toBe(4300)
    expect(priced.discountCents).toBe(430)
    expect(priced.priorityFeeCents).toBe(299)
    expect(priced.undiscountedTotalCents).toBeGreaterThan(priced.totalCents)
    expect(priced.split.businessCents + priced.split.courierCents + priced.split.platformCents + priced.taxCents).toBe(priced.totalCents)

    const shares = orderLedgerShares(priced)
    const ledgerSum = shares.reduce((sum, entry) => sum + entry.cents, 0)
    expect(ledgerSum).toBe(priced.totalCents)
  })

  it('extracts inclusive VAT without double charging and withholds it from merchant revenue in ledger shares', () => {
    const priced = priceMarketplaceOrder({
      lines: [sampleLine],
      fulfilment: 'pickup',
      taxRatePercent: 19,
      taxMode: 'inclusive',
      platformFeePercent: 5,
    })

    expect(priced.deliveryFeeCents).toBe(0)
    expect(priced.totalCents).toBe(priced.subtotalCents + priced.serviceFeeCents)
    const shares = orderLedgerShares(priced)
    expect(shares.find(entry => entry.kind === 'tax_withheld')?.cents).toBe(-priced.taxCents)
    expect(shares.reduce((sum, entry) => sum + entry.cents, 0)).toBe(priced.totalCents)
  })

  it('caps distance delivery fees and promo discounts cleanly', () => {
    expect(calculateDistanceDeliveryFee(50_000)).toBe(1200)
    expect(calculatePromoDiscount(1000, { type: 'fixed_amount', value: 5000 })).toBe(1000)
    expect(calculatePromoDiscount(5000, { type: 'percentage', value: 25, maxCents: 600 })).toBe(600)
  })
})

describe('exact integer splits and sequential allocations', () => {
  it('splits evenly and proportionally by weight without losing a cent', () => {
    expect(splitEvenly(1000, 3)).toEqual([334, 333, 333])
    expect(splitEvenly(1000, 0)).toEqual([])
    expect(allocateByWeight(100, [1, 1, 1])).toEqual([34, 33, 33])
    expect(allocateByWeight(100, [0, 0])).toBeNull()
  })

  it('allocates sequential shares deterministically across party balances', () => {
    const balances = [
      { party: 'business', cents: 2400 },
      { party: 'platform', cents: 200 },
      { party: 'tax', cents: 400 },
    ]
    const shares = [1000, 1000, 1000]
    const allocated = shares.map((_, idx) => allocateSequentialShares(balances, shares, idx)!)
    const totals = new Map<string, number>()
    for (const part of allocated) {
      for (const row of part)
        totals.set(row.party, (totals.get(row.party) ?? 0) + row.cents)
    }
    expect(totals.get('business')).toBe(2400)
    expect(totals.get('platform')).toBe(200)
    expect(totals.get('tax')).toBe(400)
  })
})

describe('arrival windows, geo, hours, and promo eligibility', () => {
  it('computes honest arrival windows and slides overdue windows forward', () => {
    expect(firstEstimateMinutes(20, 'delivery', 'standard')).toBe(32)
    expect(firstEstimateMinutes(20, 'delivery', 'priority')).toBe(28)
    expect(firstEstimateMinutes(20, 'pickup')).toBe(20)

    const now = new Date('2026-11-30T20:00:00Z')
    const late = arrivalWindow({
      orderType: 'DELIVERY',
      placedAt: '2026-11-30 18:00:00',
      estimatedMinutes: 30,
      scheduledFor: null,
      etaAt: null,
      now,
    })
    expect(late).not.toBeNull()
    expect(Date.parse(late!.latest)).toBeGreaterThan(now.valueOf())
    expect(arrivalWindow({ orderType: 'DINE_IN', placedAt: now.toISOString(), estimatedMinutes: 15, scheduledFor: null, etaAt: null, now })).toBeNull()
  })

  it('computes haversine distance, bounding box, and localized labels', () => {
    const santaMonica = { latitude: 34.0195, longitude: -118.4912 }
    const venice = { latitude: 33.985, longitude: -118.4695 }
    const d = distanceInMeters(santaMonica, venice)
    expect(d).toBeGreaterThan(4000)
    expect(d).toBeLessThan(4600)

    const box = boundingBox(santaMonica, 5000)
    expect(venice.latitude).toBeGreaterThanOrEqual(box.minLatitude)
    expect(venice.latitude).toBeLessThanOrEqual(box.maxLatitude)
    expect(isWithinRadius(santaMonica, venice, 5000)).toBe(true)
    expect(formatDistance(453, 'en')).toBe('450 m')
    expect(formatDistance(1240, 'de')).toBe('1,2 km')
  })

  it('evaluates overnight hours, wait labels, and promo eligibility', () => {
    expect(overnightClose(1320, 120)).toBe(1560)
    expect(formatMinuteOfDay(1500)).toBe('01:00')
    expect(waitLabel(45)).toBe('45 min')
    expect(waitLabel(125)).toBe('2 h 5 min')

    const status = openStatus(
      [{ dayOfWeek: 4, opensAt: 1320, closesAt: 1560, isClosed: false }],
      'UTC',
      new Date('2026-11-27T01:00:00Z'), // Friday 01:00 UTC -> inside Thursday 22:00-26:00
    )
    expect(status).toEqual({ state: 'open', closesInMinutes: 60 })

    expect(normalizePromoCode('  save-20! ')).toBe('SAVE-20')
    expect(evaluatePromoEligibility({
      id: 7,
      code: 'SAVE20',
      is_active: 1,
      discount_type: 'percentage',
      discount_value: 20,
      min_order_amount: 2500,
    }, 2000)).toEqual({ ok: false, reason: 'below_minimum', minimumCents: 2500 })

    expect(evaluatePromoEligibility({
      id: 7,
      code: 'SAVE20',
      is_active: 1,
      discount_type: 'percentage',
      discount_value: 20,
      min_order_amount: 2500,
      max_discount_amount: 1000,
    }, 3000)).toEqual({
      ok: true,
      couponId: 7,
      code: 'SAVE20',
      discount: { type: 'percentage', value: 20, maxCents: 1000 },
    })
  })
})
