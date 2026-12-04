import { describe, expect, test } from 'bun:test'
import { evaluateMerchantReferral, evaluatePunchCard } from '../loyalty'
import { evaluateLocalsSeal, scoreDiscoveryCandidate } from '../ranking'
import { evaluateSurplusBag, isPickupWindowExpired, parsePickupMinutes } from '../surplus'

describe('commerce marketplace extensions', () => {
  test('evaluatePunchCard supports percentage rewards, discount caps, and stamp expiry', () => {
    const fiftyOff = evaluatePunchCard({
      currentStamps: 5,
      targetStamps: 5,
      rewardCents: 0,
      rewardPercent: 50,
      maxDiscountCents: 2000,
    }, 3000)

    expect(fiftyOff.canRedeem).toBe(true)
    expect(fiftyOff.expired).toBe(false)
    expect(fiftyOff.rewardCents).toBe(1500)
    expect(fiftyOff.rewardPercent).toBe(50)

    const capped = evaluatePunchCard({
      currentStamps: 5,
      targetStamps: 5,
      rewardCents: 0,
      rewardPercent: 50,
      maxDiscountCents: 2000,
    }, 6000)
    expect(capped.rewardCents).toBe(2000)

    const expired = evaluatePunchCard({
      currentStamps: 5,
      targetStamps: 5,
      rewardCents: 0,
      rewardPercent: 50,
      expiresAfterDays: 30,
      lastStampAt: '2026-01-01T00:00:00Z',
      now: new Date('2026-03-01T00:00:00Z'),
    }, 3000)
    expect(expired.expired).toBe(true)
    expect(expired.canRedeem).toBe(false)
    expect(expired.currentStamps).toBe(0)
  })

  test('evaluateMerchantReferral enforces self-referral, duplicate qualification, and minimum first order', () => {
    const self = evaluateMerchantReferral({
      referrerBusinessId: 10,
      referredBusinessId: 10,
      alreadyQualified: false,
      firstOrderSubtotalCents: 2500,
      config: { referrerBonusCents: 5000, refereeBonusCents: 5000, minimumFirstOrderCents: 1500 },
    })
    expect(self.qualified).toBe(false)
    expect(self.reason).toBe('self_referral')

    const ok = evaluateMerchantReferral({
      referrerBusinessId: 10,
      referredBusinessId: 22,
      alreadyQualified: false,
      firstOrderSubtotalCents: 2500,
      config: { referrerBonusCents: 5000, refereeBonusCents: 5000, minimumFirstOrderCents: 1500 },
    })
    expect(ok.qualified).toBe(true)
    expect(ok.referrerBonusCents).toBe(5000)
    expect(ok.refereeBonusCents).toBe(5000)
  })

  test('evaluateSurplusBag enforces configurable min discount and checks pickup window expiry', () => {
    const tooSmall = evaluateSurplusBag(
      { originalPriceCents: 2000, rescuePriceCents: 1800, quantityTotal: 3 },
      { minDiscountPercent: 40 },
    )
    expect(tooSmall.ok).toBe(false)

    const good = evaluateSurplusBag(
      { originalPriceCents: 1500, rescuePriceCents: 490, quantityTotal: 4 },
      { minDiscountPercent: 40 },
    )
    expect(good.ok).toBe(true)
    if (good.ok)
      expect(good.savingsPercent).toBe(67)

    expect(parsePickupMinutes('19:30')).toBe(1170)
    expect(isPickupWindowExpired('19:30', 1180)).toBe(true)
    expect(isPickupWindowExpired('19:30', 1100)).toBe(false)
  })

  test('evaluateLocalsSeal and scoreDiscoveryCandidate reward local trust and taste match', () => {
    const seal = evaluateLocalsSeal(
      { fiveStarReviews: 4, verifiedFiveStarReviews: 3, ratingAverage: 4.5, ratingCount: 4 },
      { minFiveStarReviews: 3, requireVerifiedOrLocal: true },
    )
    expect(seal.qualified).toBe(true)
    expect(seal.reason).toBe('five_star_volume')

    const baseScore = scoreDiscoveryCandidate({
      ratingAverage: 4.7,
      ratingCount: 10,
      distanceMeters: 1000,
      openState: 'open',
      isPartner: true,
    })
    const boostedScore = scoreDiscoveryCandidate({
      ratingAverage: 4.7,
      ratingCount: 10,
      distanceMeters: 1000,
      openState: 'open',
      isPartner: true,
      localsRecommended: true,
      tasteMatchScore: 1,
    })
    expect(boostedScore).toBeGreaterThan(baseScore)
  })
})
