import { describe, expect, it } from 'bun:test'
import { parseAuctionTimestamp } from '../src/auctions/engine/anti-snipe'
import { resolveBid } from '../src/auctions/engine/proxy'
import { orderLedgerShares, priceMarketplaceOrder } from '../src/marketplace-pricing'
import { evaluatePromoEligibility } from '../src/promo'
import { breakdownFor } from '../src/sales-tax'

describe('Wave 3 commerce hardening', () => {
  it('#64: evaluatePromoEligibility treats date-only end_date as inclusive through 23:59:59Z and parses SQL UTC & numeric timestamps', () => {
    const baseCoupon = {
      id: 1,
      code: 'SAVE10',
      is_active: true,
      discount_type: 'percentage',
      discount_value: 10,
      start_date: '2026-12-01',
      end_date: '2026-12-31',
    }
    // Mid-day on final day must remain valid (not expire 24h early)
    const middayFinal = new Date('2026-12-31T15:30:00.000Z')
    expect(evaluatePromoEligibility(baseCoupon, 5000, middayFinal).ok).toBe(true)

    // 1ms after end of final day must expire
    const nextDay = new Date('2027-01-01T00:00:00.000Z')
    expect(evaluatePromoEligibility(baseCoupon, 5000, nextDay)).toEqual({ ok: false, reason: 'expired' })

    // Numeric epoch timestamps work
    const numericCoupon = {
      ...baseCoupon,
      start_date: Date.UTC(2026, 11, 1),
      end_date: Date.UTC(2026, 11, 31, 23, 59, 59),
    }
    expect(evaluatePromoEligibility(numericCoupon, 5000, middayFinal).ok).toBe(true)
  })

  it('#59: parseAuctionTimestamp interprets SQL timestamps as UTC and resolveBid rejects non-integer/negative bids', () => {
    expect(parseAuctionTimestamp('2026-12-08 18:00:00').toISOString()).toBe('2026-12-08T18:00:00.000Z')

    const item = { starting_bid: 1000, min_increment: 100, buy_now_price: null }
    expect(resolveBid(item, null, { bidderEmail: 'a@b.test', bidderName: 'A', amount: -500 }).accepted).toBe(false)
    expect(resolveBid(item, null, { bidderEmail: 'a@b.test', bidderName: 'A', amount: 1000.5 }).accepted).toBe(false)
    expect(resolveBid(item, null, { bidderEmail: 'a@b.test', bidderName: 'A', amount: Number.NaN }).accepted).toBe(false)
  })

  it('#69: tax-inclusive exemption computes exempted tax from true pre-tax net without overstatement', () => {
    // 12000 gross inclusive of 20% VAT => true pre-tax net is 10000, VAT is 2000 (not 20% of 12000 = 2400).
    const res = breakdownFor(12000, [{ id: 1, code: 'vat', name: 'VAT', rate: 20, exemptible: true }], {
      taxInclusive: true,
      exempt: true,
    })
    expect(res.exempted).toBe(2000)
    expect(res.tax).toBe(0)
  })

  it('#69: inclusive marketplace ledger splits withheld VAT across business, platform, and courier', () => {
    const priced = priceMarketplaceOrder({
      lines: [{ unitPriceCents: 10000, quantity: 1 }],
      fulfilment: 'delivery',
      distanceMeters: 2000,
      platformFeePercent: 10,
      taxRatePercent: 20,
      taxMode: 'inclusive',
    })
    const shares = orderLedgerShares(priced)
    // Total ledger still sums exactly to totalCents
    expect(shares.reduce((sum, s) => sum + s.cents, 0)).toBe(priced.totalCents)
    // Platform and courier bear their own inclusive tax shares instead of charging 100% to business
    const platformTax = shares.find(s => s.key === 'platform_tax_inside')
    const deliveryTax = shares.find(s => s.key === 'delivery_tax_inside')
    expect(platformTax?.cents).toBeLessThan(0)
    expect(deliveryTax?.cents).toBeLessThan(0)
  })
})
