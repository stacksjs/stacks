import { describe, expect, it } from 'bun:test'
import {
  addCalendarDays,
  allocateByWeight,
  allocateSequentialShares,
  arrivalWindow,
  boundingBox,
  buildConfiguredLine,
  calculateDistanceDeliveryFee,
  calculatePromoDiscount,
  configuredLineCents,
  configuredSelectionCents,
  decodeAvailabilityWindows,
  defaultModifierChoices,
  distanceInMeters,
  encodeStoredPins,
  evaluateCatalogAvailability,
  evaluatePromoEligibility,
  firstEstimateMinutes,
  firstUnansweredModifierGroup,
  formatDistance,
  formatMinuteOfDay,
  indexCatalogItems,
  isWithinRadius,
  localMidnightUnixSeconds,
  nextCadenceDate,
  nextWeekdayAfter,
  normalizePromoCode,
  openStatus,
  orderLedgerShares,
  overnightClose,
  parseAvailabilityWindows,
  parseMoneyTextToCents,
  parseStoredPins,
  priceMarketplaceOrder,
  readDeliveryPins,
  splitEvenly,
  toggleModifierChoice,
  waitLabel,
  zonedCalendarDate,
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

  it('extracts inclusive VAT without double charging and withholds each party its own share in ledger shares', () => {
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
    // The VAT inside the price is withheld from whoever earned the part it
    // sits in: the merchant for the food, the platform for its service fee.
    const withheld = shares.filter(entry => entry.kind === 'tax_withheld')
    expect(withheld.reduce((sum, entry) => sum + entry.cents, 0)).toBe(-priced.taxCents)
    expect(withheld.find(entry => entry.partyType === 'business')!.cents).toBeLessThan(0)
    expect(withheld.find(entry => entry.partyType === 'platform')!.cents).toBeLessThan(0)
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

  it('parses and evaluates scheduled catalog availability windows', () => {
    const windows = parseAvailabilityWindows([
      { dayOfWeek: 4, opensAt: 1320, closesAt: 120 },
      { dayOfWeek: 1, opensAt: 420, closesAt: 660 },
    ])
    expect(windows).toEqual([
      { dayOfWeek: 1, opensAt: 420, closesAt: 660 },
      { dayOfWeek: 4, opensAt: 1320, closesAt: 1560 },
    ])
    expect(parseAvailabilityWindows([{ dayOfWeek: 7, opensAt: 0, closesAt: 60 }])).toBeNull()
    expect(decodeAvailabilityWindows('not-json')).toEqual([])

    const index = evaluateCatalogAvailability(
      [
        { productId: 10, windows: JSON.stringify([{ dayOfWeek: 1, opensAt: 420, closesAt: 660 }]) },
        { categoryId: 2, windows: [{ dayOfWeek: 1, opensAt: 720, closesAt: 900 }] },
      ],
      { dayOfWeek: 1, minuteOfDay: 500 },
    )
    expect(index.timed(10, 1)).toBe(true)
    expect(index.available(10, 1)).toBe(true)
    expect(index.available(11, 2)).toBe(false)
    expect(index.available(99, 99)).toBe(true)
  })

  it('validates anchor-bounded delivery pins and round-trips stored pins', () => {
    const anchor = { latitude: 34.0195, longitude: -118.4912 }
    const pins = readDeliveryPins({
      dropoff: { latitude: 34.0198, longitude: -118.4911 },
      entrance: { latitude: 34.0196, longitude: -118.4913 },
      parking: { latitude: 34.1, longitude: -118.4912 }, // far beyond 250m -> rejected
    }, anchor)

    expect(pins.dropoff).toEqual({ latitude: 34.0198, longitude: -118.4911 })
    expect(pins.entrance).toEqual({ latitude: 34.0196, longitude: -118.4913 })
    expect(pins.parking).toBeNull()

    const encoded = encodeStoredPins(pins)
    expect(parseStoredPins(encoded)).toEqual({
      entrance: { latitude: 34.0196, longitude: -118.4913 },
      parking: null,
    })
  })

  it('computes recurring fulfillment cadence dates and DST-safe midnight timestamps', () => {
    expect(addCalendarDays('2026-03-31', 1)).toBe('2026-04-01')
    expect(nextWeekdayAfter(5, '2026-05-01')).toBe('2026-05-08') // Friday -> next Friday
    expect(nextCadenceDate('2026-05-01', 'weekly')).toBe('2026-05-08')
    expect(nextCadenceDate('2026-05-01', 'biweekly')).toBe('2026-05-15')
    // 5th Friday of May 2026 (May 29) -> June 2026 has 4 Fridays, clamps to 4th Friday (June 26)
    expect(nextCadenceDate('2026-05-29', 'monthly')).toBe('2026-06-26')
    expect(zonedCalendarDate(new Date('2026-07-15T05:30:00Z'), 'America/Los_Angeles')).toEqual({
      date: '2026-07-14',
      hour: 22,
    })
    // Los Angeles PDT (UTC-7) midnight on 2026-07-15 is 2026-07-15T07:00:00Z
    expect(localMidnightUnixSeconds('2026-07-15', 'America/Los_Angeles')).toBe(Date.parse('2026-07-15T07:00:00Z') / 1000)
    expect(localMidnightUnixSeconds('2026-02-30', 'UTC')).toBeNull()
  })

  it('handles product modifier selection, line construction, and money text parsing', () => {
    const item = {
      id: 42,
      name: 'Margherita',
      priceCents: 1400,
      groups: [
        {
          id: 1,
          min: 1,
          max: 1,
          options: [
            { id: 101, name: '12 inch', priceDeltaCents: 0, isDefault: true },
            { id: 102, name: '16 inch', priceDeltaCents: 400 },
          ],
        },
        {
          id: 2,
          min: 0,
          max: 2,
          options: [
            { id: 201, name: 'Burrata', priceDeltaCents: 350 },
            { id: 202, name: 'Basil', priceDeltaCents: 100 },
            { id: 203, name: 'Olives', priceDeltaCents: 150 },
          ],
        },
      ],
    }

    expect(indexCatalogItems({ sections: [{ items: [item] }] }).get(42)?.name).toBe('Margherita')
    const defaults = defaultModifierChoices(item)
    expect(defaults).toEqual({ 1: [101], 2: [] })
    expect(firstUnansweredModifierGroup(item, defaults)).toBeNull()
    expect(firstUnansweredModifierGroup(item, { 1: [], 2: [] })?.id).toBe(1)

    // Required single-select cannot untick last option, switches cleanly on another option
    expect(toggleModifierChoice(item.groups[0]!, [101], 101)).toBeNull()
    expect(toggleModifierChoice(item.groups[0]!, [101], 102)).toEqual([102])
    // Multi-select respects max=2
    expect(toggleModifierChoice(item.groups[1]!, [201, 202], 203)).toBeNull()
    expect(toggleModifierChoice(item.groups[1]!, [201], 202)).toEqual([201, 202])

    const choices = { 1: [102], 2: [201] }
    const line = buildConfiguredLine(item, 2, choices, 'extra crispy')
    expect(line.modifierIds).toEqual([102, 201])
    expect(line.labels).toEqual(['16 inch', 'Burrata'])
    expect(configuredLineCents(item, line)).toBe((1400 + 400 + 350) * 2)
    expect(configuredSelectionCents({ item, quantity: 2, choices })).toBe(4300)

    expect(parseMoneyTextToCents('12,50')).toBe(1250)
    expect(parseMoneyTextToCents('0.75')).toBe(75)
    expect(parseMoneyTextToCents('abc')).toBeNull()
  })
})
