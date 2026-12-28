import type { debitDetailsOf, debitEventOf, mandateReferenceOf, retrieveDebitMandate } from '../src/direct-debit'
import type { refundedThisTime } from '../src/driver/stripe'
import type { cardPresentDetails, latestChargeId, StripeTerminal, TerminalPaymentIntent, TerminalRefund } from '../src/terminal'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _DebitDetailsParam = Expect<Equal<Parameters<typeof debitDetailsOf>[0], unknown>>
type _MandateRefParam = Expect<Equal<Parameters<typeof mandateReferenceOf>[0], unknown>>
type _RetrieveMandateReturn = Expect<Equal<ReturnType<Parameters<typeof retrieveDebitMandate>[0]['mandates']['retrieve']>, Promise<unknown>>>
type _DebitEventParam = Expect<Equal<Parameters<typeof debitEventOf>[0], { type?: string, data?: { object?: unknown } } | null | undefined>>

type _TerminalPI = Expect<Equal<ReturnType<StripeTerminal['createPaymentIntent']>, Promise<TerminalPaymentIntent>>>
type _TerminalRetrievePI = Expect<Equal<ReturnType<StripeTerminal['retrievePaymentIntent']>, Promise<TerminalPaymentIntent>>>
type _TerminalCancelPI = Expect<Equal<ReturnType<StripeTerminal['cancelPaymentIntent']>, Promise<TerminalPaymentIntent>>>
type _TerminalRefund = Expect<Equal<ReturnType<StripeTerminal['refund']>, Promise<TerminalRefund>>>
type _CardPresentParam = Expect<Equal<Parameters<typeof cardPresentDetails>[0], unknown>>
type _LatestChargeParam = Expect<Equal<Parameters<typeof latestChargeId>[0], unknown>>
type _RefundedChargeParam = Expect<Equal<Parameters<typeof refundedThisTime>[0], { amount_refunded?: unknown }>>
type _RefundedPreviousParam = Expect<Equal<Parameters<typeof refundedThisTime>[1], { amount_refunded?: unknown } | null | undefined>>

type _All = [
  _DebitDetailsParam,
  _MandateRefParam,
  _RetrieveMandateReturn,
  _DebitEventParam,
  _TerminalPI,
  _TerminalRetrievePI,
  _TerminalCancelPI,
  _TerminalRefund,
  _CardPresentParam,
  _LatestChargeParam,
  _RefundedChargeParam,
  _RefundedPreviousParam,
]
export type { _All }
