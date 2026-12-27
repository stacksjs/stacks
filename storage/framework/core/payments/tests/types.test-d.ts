import type {
  BuiltInPaymentDriver,
  CheckoutMode,
  CheckoutPaymentMethod,
  CheckoutRequest,
  CurrencyCode,
  DriverProrationBehavior,
  Money,
  PaymentDriver,
  PaymentDriverName,
  PaymentEvent,
  PaymentInterval,
  RefundReason,
} from '../src/index'
import {
  assertStripeDriver,
  configuredPaymentDriver,
  isPaymentDriverConfigured,
  methodSupportsCurrency,
  paymentDriver,
  paymentMethodsFor,
} from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// BuiltInPaymentDriver is the exact union of shipped drivers
type _BuiltIn = Expect<Equal<BuiltInPaymentDriver, 'stripe' | 'adyen' | 'paddle' | 'lemonsqueezy'>>

// configuredPaymentDriver() returns PaymentDriverName
type _Configured = Expect<Equal<ReturnType<typeof configuredPaymentDriver>, PaymentDriverName>>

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

type _All = [_BuiltIn, _Configured, _DriverName, _EventProvider]
export type { _All }
