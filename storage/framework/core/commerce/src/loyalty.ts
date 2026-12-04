/**
 * Merchant-owned loyalty punch cards, transparent consumer membership passes
 * (waiving platform fees without cutting merchant revenue), and dual-sided
 * referral rewards.
 */

export interface PunchCardState {
  currentStamps: number
  targetStamps: number
  rewardCents: number
  /** Optional percentage discount (0..100), e.g. 50 for "5 orders -> 50% off". */
  rewardPercent?: number
  /** Optional cap in cents when applying a percentage reward. */
  maxDiscountCents?: number
  minimumOrderCents?: number
  /** Optional inactivity expiry window in days (0 or omitted disables expiry). */
  expiresAfterDays?: number
  lastStampAt?: string | Date | null
  now?: Date
}

export interface PunchCardEvaluation {
  currentStamps: number
  targetStamps: number
  stampsRemaining: number
  canRedeem: boolean
  expired: boolean
  rewardCents: number
  rewardPercent: number
  /** Stamps after earning one stamp on an eligible non-redemption order. */
  nextStampsAfterOrder: number
}

export function evaluatePunchCard(
  state: PunchCardState,
  orderSubtotalCents: number,
): PunchCardEvaluation {
  const target = Math.max(1, Math.trunc(state.targetStamps))
  const nowMs = (state.now ?? new Date()).getTime()
  const expiresDays = Math.max(0, Math.trunc(state.expiresAfterDays ?? 0))
  const lastMs = state.lastStampAt ? new Date(state.lastStampAt).getTime() : Number.NaN
  const expired = expiresDays > 0 && Number.isFinite(lastMs) && (nowMs - lastMs) > expiresDays * 86_400_000

  const current = expired ? 0 : Math.max(0, Math.trunc(state.currentStamps))
  const minOrder = Math.max(0, Math.round(state.minimumOrderCents ?? 0))
  const safeSubtotal = Math.max(0, Math.round(orderSubtotalCents))
  const eligibleOrder = safeSubtotal >= minOrder
  const rewardPercent = Math.max(0, Math.min(100, Math.round(state.rewardPercent ?? 0)))
  const fixedReward = Math.max(0, Math.round(state.rewardCents ?? 0))
  const hasReward = rewardPercent > 0 || fixedReward > 0
  const canRedeem = hasReward && current >= target && eligibleOrder

  let discountCents = 0
  if (canRedeem) {
    if (rewardPercent > 0) {
      const rawPct = Math.round((safeSubtotal * rewardPercent) / 100)
      const cap = state.maxDiscountCents && state.maxDiscountCents > 0
        ? Math.round(state.maxDiscountCents)
        : safeSubtotal
      discountCents = Math.min(safeSubtotal, cap, rawPct)
    }
    else {
      discountCents = Math.min(fixedReward, safeSubtotal)
    }
  }

  return {
    currentStamps: current,
    targetStamps: target,
    stampsRemaining: Math.max(0, target - current),
    canRedeem,
    expired,
    rewardCents: discountCents,
    rewardPercent,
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

export interface MerchantReferralConfig {
  referrerBonusCents: number
  refereeBonusCents: number
  minimumFirstOrderCents?: number
}

export interface MerchantReferralEvaluation {
  qualified: boolean
  reason?: 'self_referral' | 'already_qualified' | 'below_minimum'
  referrerBonusCents: number
  refereeBonusCents: number
}

/**
 * Evaluate a B2B restaurant-to-restaurant referral once the referred merchant
 * completes its first qualifying order.
 */
export function evaluateMerchantReferral(input: {
  referrerBusinessId: number
  referredBusinessId: number
  alreadyQualified: boolean
  firstOrderSubtotalCents: number
  config: MerchantReferralConfig
}): MerchantReferralEvaluation {
  if (input.referrerBusinessId === input.referredBusinessId)
    return { qualified: false, reason: 'self_referral', referrerBonusCents: 0, refereeBonusCents: 0 }
  if (input.alreadyQualified)
    return { qualified: false, reason: 'already_qualified', referrerBonusCents: 0, refereeBonusCents: 0 }
  const minOrder = Math.max(0, Math.round(input.config.minimumFirstOrderCents ?? 0))
  if (Math.round(input.firstOrderSubtotalCents) < minOrder)
    return { qualified: false, reason: 'below_minimum', referrerBonusCents: 0, refereeBonusCents: 0 }

  return {
    qualified: true,
    referrerBonusCents: Math.max(0, Math.round(input.config.referrerBonusCents)),
    refereeBonusCents: Math.max(0, Math.round(input.config.refereeBonusCents)),
  }
}
