import { describe, expect, test } from 'bun:test'
import {
  aggregateDishSentiment,
  bayesianRating,
  buildCourierOfferSummary,
  calculateLineItemRefund,
  calculatePeakIncentiveCents,
  calculateSubstitutionDelta,
  evaluateBatchEligibility,
  evaluateBuyerIssueRisk,
  evaluateKitchenTiming,
  evaluateMembershipPass,
  evaluatePunchCard,
  evaluateReferralReward,
  isEligibleForChaining,
  isKitchenPaused,
  parseRawMenuText,
  pauseUntilForMinutes,
  predictiveDispatchDelaySeconds,
  scoreDiscoveryCandidate,
  shouldEscalateUnacknowledgedOrder,
} from '../index'

describe('marketplace ranking and dish sentiment', () => {
  test('bayesianRating prevents a single 5-star review from beating 200 4.9-star reviews', () => {
    const oneReview = bayesianRating(5.0, 1)
    const established = bayesianRating(4.9, 200)
    expect(established).toBeGreaterThan(oneReview)
    expect(bayesianRating(4.5, 0)).toBe(0)
  })

  test('scoreDiscoveryCandidate ranks open nearby high-confidence partners above closed listings', () => {
    const openPartner = scoreDiscoveryCandidate({
      ratingAverage: 4.8,
      ratingCount: 120,
      verifiedRatingCount: 110,
      distanceMeters: 900,
      estimatedMinutes: 25,
      openState: 'open',
      isPartner: true,
      hasActivePromo: true,
      previousOrderCount: 2,
    })
    const closedListing = scoreDiscoveryCandidate({
      ratingAverage: 5.0,
      ratingCount: 1,
      distanceMeters: 4000,
      openState: 'closed',
      isPartner: false,
    })
    expect(openPartner).toBeGreaterThan(closedListing)
  })

  test('aggregateDishSentiment assigns crowd_favorite and most_ordered badges', () => {
    const map = aggregateDishSentiment([
      { productId: 1, thumbsUp: 19, thumbsDown: 1, orderCount: 40, reorderCount: 12 },
      { productId: 2, thumbsUp: 2, thumbsDown: 0, orderCount: 55, reorderCount: 4 },
      { productId: 3, thumbsUp: 5, thumbsDown: 5, orderCount: 10, reorderCount: 8 },
    ])
    expect(map.get(1)?.approvalPercent).toBe(95)
    expect(map.get(1)?.badge).toBe('crowd_favorite')
    expect(map.get(2)?.approvalPercent).toBeNull()
    expect(map.get(2)?.badge).toBe('most_ordered')
    expect(map.get(3)?.approvalPercent).toBe(50)
  })
})

describe('predictive dispatch, batching, chaining, and upfront offers', () => {
  test('predictiveDispatchDelaySeconds dispatches before prep finishes', () => {
    expect(predictiveDispatchDelaySeconds({ prepMinutes: 20, courierTravelSeconds: 480 })).toBe(600)
    expect(predictiveDispatchDelaySeconds({ prepMinutes: 5, courierTravelSeconds: 480 })).toBe(0)
  })

  test('evaluateBatchEligibility enforces priority exclusivity and corridor limits', () => {
    const active = [
      { orderId: 10, type: 'pickup' as const, priority: false, coordinates: { latitude: 34.0195, longitude: -118.4912 } },
      { orderId: 10, type: 'dropoff' as const, priority: false, coordinates: { latitude: 34.025, longitude: -118.48 } },
    ]
    const priorityBlocked = evaluateBatchEligibility(active, {
      orderId: 11,
      priority: true,
      pickup: { latitude: 34.0196, longitude: -118.491 },
      dropoff: { latitude: 34.026, longitude: -118.479 },
    })
    expect(priorityBlocked.eligible).toBe(false)
    expect(priorityBlocked.reason).toBe('priority_exclusive')

    const nearby = evaluateBatchEligibility(active, {
      orderId: 12,
      priority: false,
      pickup: { latitude: 34.02, longitude: -118.49 },
      dropoff: { latitude: 34.026, longitude: -118.479 },
    })
    expect(nearby.eligible).toBe(true)
  })

  test('isEligibleForChaining unlocks next offer near dropoff', () => {
    expect(isEligibleForChaining({ remainingMeters: 400, remainingEtaSeconds: 240 })).toBe(true)
    expect(isEligibleForChaining({ remainingMeters: 2000, remainingEtaSeconds: 120 })).toBe(true)
    expect(isEligibleForChaining({ remainingMeters: 2000, remainingEtaSeconds: 480 })).toBe(false)
  })

  test('buildCourierOfferSummary and calculatePeakIncentiveCents compute guaranteed pay', () => {
    const peak = calculatePeakIncentiveCents({ waitingDeliveries: 6, availableCouriers: 2 })
    expect(peak).toBe(450)
    const offer = buildCourierOfferSummary({
      deliveryFeeCents: 450,
      tipCents: 500,
      peakIncentiveCents: peak,
      currency: 'usd',
      pickupToDropoffMeters: 2400,
      courierToPickupMeters: 800,
      vehicleType: 'bicycle',
    })
    expect(offer.guaranteedPayCents).toBe(1400)
    expect(offer.totalDistanceMeters).toBe(3200)
    expect(offer.estimatedMinutes).toBeGreaterThanOrEqual(15)
  })
})

describe('post-order issues, partial refunds, and risk scoring', () => {
  test('calculateLineItemRefund computes exact partial line and proportional tax refund', () => {
    const result = calculateLineItemRefund({
      category: 'missing_item',
      orderSubtotalCents: 3000,
      orderTaxCents: 300,
      orderDeliveryFeeCents: 399,
      orderServiceFeeCents: 300,
      orderTotalCents: 3999,
      affectedLines: [{ orderItemId: 1, lineSubtotalCents: 1500, affectedQuantity: 1, orderedQuantity: 1 }],
    })
    expect(result.itemRefundCents).toBe(1500)
    expect(result.taxRefundCents).toBe(150)
    expect(result.totalRefundCents).toBe(1650)
    expect(result.faultParty).toBe('merchant')
  })

  test('evaluateBuyerIssueRisk auto-approves honest claims and routes high velocity to review', () => {
    expect(evaluateBuyerIssueRisk({
      completedOrderCount: 15,
      recentIssueCount30d: 0,
      lifetimeIssueCount: 1,
      requestedRefundCents: 1200,
      hasPhotoEvidence: true,
    }).decision).toBe('auto_approve')

    expect(evaluateBuyerIssueRisk({
      completedOrderCount: 4,
      recentIssueCount30d: 3,
      lifetimeIssueCount: 3,
      requestedRefundCents: 4500,
      hasPhotoEvidence: false,
    }).decision).toBe('manual_review')
  })

  test('calculateSubstitutionDelta distinguishes refund, charge, and even swaps', () => {
    expect(calculateSubstitutionDelta(1400, 1200)).toEqual({ deltaCents: -200, action: 'refund' })
    expect(calculateSubstitutionDelta(1400, 1600)).toEqual({ deltaCents: 200, action: 'charge' })
    expect(calculateSubstitutionDelta(1400, null)).toEqual({ deltaCents: -1400, action: 'refund' })
  })
})

describe('loyalty, kitchen status, and menu import', () => {
  test('evaluatePunchCard, evaluateMembershipPass, and evaluateReferralReward', () => {
    const card = evaluatePunchCard({ currentStamps: 8, targetStamps: 8, rewardCents: 1000, minimumOrderCents: 1200 }, 1500)
    expect(card.canRedeem).toBe(true)
    expect(card.rewardCents).toBe(1000)

    const pass = evaluateMembershipPass({
      subtotalCents: 2500,
      platformFeePercent: 10,
      priorityFeeCents: 299,
      pass: { active: true, waiveServiceFee: true, waivePriorityFee: true, minimumSubtotalCents: 1500 },
    })
    expect(pass.serviceFeeWaivedCents).toBe(250)
    expect(pass.priorityFeeWaivedCents).toBe(299)
    expect(pass.effectivePlatformFeePercent).toBe(0)

    const ref = evaluateReferralReward({
      referrerCustomerId: 1,
      refereeCustomerId: 2,
      refereePriorCompletedOrders: 0,
      orderSubtotalCents: 2000,
      config: { referrerCreditCents: 1000, refereeCreditCents: 1000, minimumFirstOrderCents: 1500 },
    })
    expect(ref.eligible).toBe(true)
    expect(ref.refereeCreditCents).toBe(1000)
  })

  test('evaluateKitchenTiming and escalation handle busy bumps and pauses', () => {
    const now = new Date('2026-11-30T20:00:00Z')
    const until = pauseUntilForMinutes(30, now)
    expect(isKitchenPaused(until, now)).toBe(true)
    const timing = evaluateKitchenTiming({
      basePrepMinutes: 15,
      busyBumpMinutes: 15,
      pausedUntilIso: until,
      activeOrderCount: 9,
    }, { now })
    expect(timing.paused).toBe(true)
    expect(timing.effectivePrepMinutes).toBe(36)
    expect(timing.busyLevel).toBe('slammed')

    expect(shouldEscalateUnacknowledgedOrder({
      placedAtIso: '2026-11-30T19:55:00Z',
      acknowledgedAtIso: null,
      now,
      thresholdSeconds: 180,
    }).escalate).toBe(true)
  })

  test('parseRawMenuText extracts sections, prices, descriptions, dietary tags, and allergens', () => {
    const doc = parseRawMenuText(`
      TACOS
      Carnitas Taco (GF) - Slow braised pork with salsa verde $4.50
      Mushroom Taco (Vegan) $4.25
      Roasted oyster mushrooms with cashew crema

      DRINKS
      Horchata 4,50 €
    `)
    expect(doc.sections.length).toBe(2)
    expect(doc.totalItems).toBe(3)
    expect(doc.sections[0]?.items[0]?.priceCents).toBe(450)
    expect(doc.sections[0]?.items[0]?.dietaryTags).toContain('gluten-free')
    expect(doc.sections[0]?.items[1]?.dietaryTags).toContain('vegan')
    expect(doc.sections[0]?.items[1]?.allergens).toContain('Nuts')
    expect(doc.sections[1]?.items[0]?.priceCents).toBe(450)
  })
})
