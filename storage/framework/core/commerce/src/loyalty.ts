/**
 * Merchant-owned loyalty punch cards, transparent consumer membership passes
 * (waiving platform fees without cutting merchant revenue), and dual-sided
 * referral rewards.
 */

export interface PunchCardState {
  currentStamps: number
  targetStamps: number
  rewardCents: number
  minimumOrderCents?: number
}

export interface PunchCardEvaluation {
  currentStamps: number
  targetStamps: number
  stampsRemaining: number
  canRedeem: boolean
  rewardCents: number
  /** Stamps after earning one stamp on an eligible non-redemption order. */
  nextStampsAfterOrder: number
}

export function evaluatePunchCard(
  state: PunchCardState,
  orderSubtotalCents: number,
): PunchCardEvaluation {
  const target = Math.max(1, Math.trunc(state.targetStamps))
  const current = Math.max(0, Math.trunc(state.currentStamps))
  const minOrder = Math.max(0, Math.round(state.minimumOrderCents ?? 0))
  const eligibleOrder = orderSubtotalCents >= minOrder
  const canRedeem = current >= target && eligibleOrder
  const rewardCents = canRedeem ? Math.min(Math.max(0, Math.round(state.rewardCents)), Math.max(0, Math.round(orderSubtotalCents))) : 0

  return {
    currentStamps: current,
    targetStamps: target,
    stampsRemaining: Math.max(0, target - current),
    canRedeem,
    rewardCents,
    nextStampsAfterOrder: eligibleOrder ? Math.min(target, current + 1) : current,
  }
}

export interface MembershipPassBenefits {
  active: boolean
  waiveServiceFee: boolean
  waivePriorityFee?: boolean
  minimumSubtotalCents?: number
}

export interface MembershipPassAdjustment {
  serviceFeeWaivedCents: number
  priorityFeeWaivedCents: number
  totalSavingsCents: number
  effectivePlatformFeePercent: number
}

/**
 * Evaluate transparent co-op membership pass benefits on an order.
 * Only platform-retained service fees (and optional priority upgrade perks)
 * are waived; merchant food revenue and courier base pay are never reduced.
 */
export function evaluateMembershipPass(
  input: {
    subtotalCents: number
    platformFeePercent: number
    priorityFeeCents?: number
    pass: MembershipPassBenefits | null | undefined
  },
): MembershipPassAdjustment {
  const pass = input.pass
  if (!pass || !pass.active) {
    return {
      serviceFeeWaivedCents: 0,
      priorityFeeWaivedCents: 0,
      totalSavingsCents: 0,
      effectivePlatformFeePercent: input.platformFeePercent,
    }
  }

  const minSubtotal = Math.max(0, Math.round(pass.minimumSubtotalCents ?? 0))
  if (input.subtotalCents < minSubtotal) {
    return {
      serviceFeeWaivedCents: 0,
      priorityFeeWaivedCents: 0,
      totalSavingsCents: 0,
      effectivePlatformFeePercent: input.platformFeePercent,
    }
  }

  const rawServiceFee = Math.floor((Math.max(0, input.subtotalCents) * input.platformFeePercent) / 100)
  const serviceFeeWaivedCents = pass.waiveServiceFee ? rawServiceFee : 0
  const priorityFeeWaivedCents = pass.waivePriorityFee ? Math.max(0, Math.round(input.priorityFeeCents ?? 0)) : 0

  return {
    serviceFeeWaivedCents,
    priorityFeeWaivedCents,
    totalSavingsCents: serviceFeeWaivedCents + priorityFeeWaivedCents,
    effectivePlatformFeePercent: pass.waiveServiceFee ? 0 : input.platformFeePercent,
  }
}

export interface ReferralRewardConfig {
  referrerCreditCents: number
  refereeCreditCents: number
  minimumFirstOrderCents: number
}

export interface ReferralRewardEvaluation {
  eligible: boolean
  reason?: 'already_ordered' | 'below_minimum' | 'self_referral'
  referrerCreditCents: number
  refereeCreditCents: number
}

export function evaluateReferralReward(input: {
  referrerCustomerId: number
  refereeCustomerId: number
  refereePriorCompletedOrders: number
  orderSubtotalCents: number
  config: ReferralRewardConfig
}): ReferralRewardEvaluation {
  if (input.referrerCustomerId === input.refereeCustomerId) {
    return { eligible: false, reason: 'self_referral', referrerCreditCents: 0, refereeCreditCents: 0 }
  }
  if (input.refereePriorCompletedOrders > 0) {
    return { eligible: false, reason: 'already_ordered', referrerCreditCents: 0, refereeCreditCents: 0 }
  }
  if (input.orderSubtotalCents < input.config.minimumFirstOrderCents) {
    return { eligible: false, reason: 'below_minimum', referrerCreditCents: 0, refereeCreditCents: 0 }
  }

  return {
    eligible: true,
    referrerCreditCents: Math.max(0, Math.round(input.config.referrerCreditCents)),
    refereeCreditCents: Math.max(0, Math.round(input.config.refereeCreditCents)),
  }
}
