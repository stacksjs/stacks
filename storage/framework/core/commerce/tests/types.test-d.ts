import type {
  ConfirmInventoryHoldResult,
  InventoryHoldStatus,
  PhysicalStockLevel,
  ReleaseInventoryHoldResult,
  ReserveInventoryResult,
} from '../src/inventory-holds'
import type {
  EffectiveKitchenTiming,
  KitchenBusyLevel,
} from '../src/kitchen-status'
import type {
  MerchantReferralDisqualificationReason,
  MerchantReferralEvaluation,
  ReferralIneligibilityReason,
  ReferralRewardEvaluation,
} from '../src/loyalty'
import type { PromoDiscountType, PromoEvaluation } from '../src/promo'
import type { RefundAllocation } from '../src/refund-allocation'
import { allocateRefund } from '../src/refund-allocation'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// Discriminated ReferralRewardEvaluation & MerchantReferralEvaluation
declare const refEval: ReferralRewardEvaluation

if (refEval.eligible) {
  const _noReason: undefined = refEval.reason
  void _noReason
}
else {
  type _Reason = Expect<Equal<typeof refEval.reason, ReferralIneligibilityReason>>
  const _zero: 0 = refEval.referrerCreditCents
  void _zero
}

declare const merchEval: MerchantReferralEvaluation

if (!merchEval.qualified) {
  type _MerchReason = Expect<Equal<typeof merchEval.reason, MerchantReferralDisqualificationReason>>
  const _zero: 0 = merchEval.refereeBonusCents
  void _zero
}

// Discriminated PromoEvaluation (below_minimum guarantees minimumCents: number)
declare const promoEval: PromoEvaluation

if (promoEval.ok) {
  const _id: number = promoEval.couponId
  const _noReason: undefined = promoEval.reason
  void [_id, _noReason]
}
else if (promoEval.reason === 'below_minimum') {
  const _min: number = promoEval.minimumCents
  void _min
}
else {
  const _noMin: undefined = promoEval.minimumCents
  void _noMin
}

// Discriminated EffectiveKitchenTiming
declare const kitchen: EffectiveKitchenTiming

if (kitchen.paused) {
  const _until: string = kitchen.pausedUntilIso
  void _until
}
else {
  const _nullUntil: null = kitchen.pausedUntilIso
  void _nullUntil
}

// Discriminated inventory hold results
declare const reserveRes: ReserveInventoryResult

if (reserveRes.ok) {
  const _avail: number = reserveRes.availableAfter
  void _avail
}

declare const confirmRes: ConfirmInventoryHoldResult

if (!confirmRes.ok && confirmRes.reason === 'invalid-status') {
  const _st: InventoryHoldStatus = confirmRes.status
  void _st
}
else if (!confirmRes.ok && confirmRes.reason === 'expired') {
  const _exp: 'expired' = confirmRes.status
  void _exp
}

declare const releaseRes: ReleaseInventoryHoldResult

if (!releaseRes.ok && releaseRes.reason === 'invalid-status') {
  const _st: InventoryHoldStatus = releaseRes.status
  void _st
}

const _busy: KitchenBusyLevel = 'slammed'
const _stock: PhysicalStockLevel = 'untracked'
const _discountType: PromoDiscountType = 'percentage'
const _refund: RefundAllocation = allocateRefund(500, 300, 300)
void [_busy, _stock, _discountType, _refund]

type _All = [Expect<Equal<KitchenBusyLevel, 'normal' | 'busy' | 'slammed'>>]
export type { _All }
