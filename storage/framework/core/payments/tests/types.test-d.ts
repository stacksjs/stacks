import type {
  AccessGrantingSubscriptionStatus,
  BillableOwner,
  BuiltInPaymentDriver,
  CheckoutMode,
  CheckoutOutcomeMode,
  CheckoutPaymentMethod,
  CheckoutRequest,
  CouponDuration,
  CurrencyCode,
  DriverProrationBehavior,
  EntitlementStatus,
  Money,
  PaymentDriver,
  PaymentDriverName,
  PaymentEvent,
  PaymentInterval,
  PeriodBounds,
  ProcessWebhookResult,
  RefundReason,
  UpcomingInvoiceStatus,
  UsageAdmissionBlockReason,
  UsageAdmissionResult,
} from '../src/index'
import {
  assertStripeDriver,
  configuredPaymentDriver,
  formatAmount,
  isPaymentDriverConfigured,
  methodSupportsCurrency,
  minorUnitExponent,
  paymentDriver,
  paymentMethodsFor,
  subscriptionGrantsAccess,
} from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// BuiltInPaymentDriver is the exact union of shipped drivers
type _BuiltIn = Expect<Equal<BuiltInPaymentDriver, 'stripe' | 'adyen' | 'paddle' | 'lemonsqueezy'>>
type _EntitlementStatus = Expect<Equal<EntitlementStatus, 'active' | 'trialing' | 'past_due' | 'free' | 'none'>>
type _CheckoutOutcomeMode = Expect<Equal<CheckoutOutcomeMode, 'payment' | 'subscription'>>
type _CouponDuration = Expect<Equal<CouponDuration, 'forever' | 'once' | 'repeating'>>
type _UpcomingStatus = Expect<Equal<UpcomingInvoiceStatus, 'upcoming' | 'paid'>>

// configuredPaymentDriver() returns PaymentDriverName
type _Configured = Expect<Equal<ReturnType<typeof configuredPaymentDriver>, PaymentDriverName>>

// subscriptionGrantsAccess narrows string status to AccessGrantingSubscriptionStatus
declare const rawSubStatus: string | null | undefined

if (subscriptionGrantsAccess(rawSubStatus)) {
  type _ActiveOrTrial = Expect<Equal<typeof rawSubStatus, AccessGrantingSubscriptionStatus>>
  const _s: AccessGrantingSubscriptionStatus = rawSubStatus
  void _s
}

// Discriminated UsageAdmissionResult
declare const admission: UsageAdmissionResult

if (!admission.allowed) {
  type _Blocked = Expect<Equal<typeof admission.blockedBy, UsageAdmissionBlockReason>>
  const _reason: string = admission.reason
  void _reason
}
else {
  const _noBlock: undefined = admission.blockedBy
  void _noBlock
}

// Discriminated ProcessWebhookResult
declare const webhookRes: ProcessWebhookResult

if (webhookRes.success) {
  const _evType: string = webhookRes.eventType
  void _evType
}
else if (webhookRes.stage === 'signature') {
  const _badSig: 400 = webhookRes.statusCode
  void _badSig
}
else {
  const _handlerFail: 500 = webhookRes.statusCode
  const _evType: string = webhookRes.eventType
  void [_handlerFail, _evType]
}

const _owner: BillableOwner = { type: 'team', id: 1 }
const _bounds: PeriodBounds = { start: null, end: null }
const _exp: number = minorUnitExponent('jpy', 'stripe')
const _fmt: string = formatAmount(1000, 'eur')
void [_owner, _bounds, _exp, _fmt]

// paymentDriver / isPaymentDriverConfigured / assertStripeDriver accept literal unions + custom names
const _callDriver = () => {
  isPaymentDriverConfigured('stripe')
  isPaymentDriverConfigured('custom-psp')
  paymentDriver('adyen')
  paymentDriver('custom-psp')
  assertStripeDriver('billingPortal')
  assertStripeDriver('custom-op')
}
void _callDriver

// Money and CheckoutRequest carry CurrencyCode, CheckoutMode, CheckoutPaymentMethod, and readonly lists
const _money: Money = { amount: 2500, currency: 'usd' }
const _customCurrency: CurrencyCode = 'zar'
const _mode: CheckoutMode = 'subscription'
const _interval: PaymentInterval = 'month'
const _method: CheckoutPaymentMethod = 'sepa_debit'
const _reason: RefundReason = 'requested_by_customer'
const _proration: DriverProrationBehavior = 'create_prorations'
void _money
void _customCurrency
void _mode
void _interval
void _method
void _reason
void _proration

const _checkout: CheckoutRequest = {
  mode: 'payment',
  currency: 'eur',
  lines: [{ name: 'Pro Plan', unitAmount: 1900, quantity: 1 }] as const,
  paymentMethods: ['card', 'sepa_debit'] as const,
  metadata: { orderId: '42' } as const,
  successUrl: 'https://example.com/ok',
}
void _checkout

// Direct-debit currency helpers accept CurrencyCode
const _supports = () => [
  methodSupportsCurrency('sepa_debit', 'eur'),
  paymentMethodsFor(['card', 'sepa_debit'], 'usd'),
]
void _supports

// PaymentDriver.name and PaymentEvent.provider carry PaymentDriverName
type _DriverName = Expect<Equal<PaymentDriver['name'], PaymentDriverName>>
type _EventProvider = Expect<Equal<PaymentEvent['provider'], PaymentDriverName>>

type _All = [_BuiltIn, _EntitlementStatus, _CheckoutOutcomeMode, _CouponDuration, _UpcomingStatus, _Configured, _DriverName, _EventProvider]
export type { _All }
