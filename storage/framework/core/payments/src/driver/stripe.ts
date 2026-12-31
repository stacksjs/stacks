import type Stripe from 'stripe'
import type {
  BillingPortalSession,
  ChargeOptions,
  CheckoutRequest,
  CheckoutSession,
  CreatePaymentOptions,
  Customer,
  DriverCouponOptions,
  DriverInvoice,
  DriverInvoiceStatus,
  DriverQuantityUpdateOptions,
  Money,
  Payer,
  PaymentDriver,
  PaymentEvent,
  PaymentEventType,
  PaymentOperation,
  PaymentResult,
  PaymentStatus,
  RefundOptions,
  RefundResult,
  RefundStatus,
  StoredPaymentMethod,
  SubscriptionPrice,
  SubscriptionStatus,
  SubscriptionSummary,
  WebhookRequest,
} from './types'
import { assertMoney, headerOf, PaymentUnsupportedError, WebhookNotConfiguredError, WebhookSignatureError } from './types'

/**
 * The Stripe calls the driver needs, separated from the mapping so the mapping
 * is testable without Stripe. The defaults delegate to the billable modules
 * Stacks already had, so a Stripe app keeps their idempotency keys,
 * same-origin redirect checks and `stripe_id` bookkeeping unchanged.
 */
export interface StripeOperations {
  customer: (payer: Payer) => Promise<Stripe.Customer>
  createIntent: (payer: Payer, params: Stripe.PaymentIntentCreateParams, idempotencyKey?: string) => Promise<Stripe.PaymentIntent>
  refund: (paymentIntentId: string, params: Stripe.RefundCreateParams & { idempotencyKey?: string }) => Promise<Stripe.Refund>
  createCheckout: (payer: Payer, params: Stripe.Checkout.SessionCreateParams, idempotencyKey?: string) => Promise<Stripe.Checkout.Session>
  listPaymentMethods: (customerId: string) => Promise<Stripe.PaymentMethod[]>
  deletePaymentMethod: (payer: Payer, paymentMethodId: string) => Promise<unknown>
  subscribe: (payer: Payer, type: string, lookupKey: string) => Promise<Stripe.Subscription>
  cancelSubscription: (subscriptionId: string, atPeriodEnd: boolean) => Promise<Stripe.Subscription>
  listSubscriptions: (customerId: string) => Promise<Stripe.Subscription[]>
  /** `tolerance`: seconds of clock skew a signature may have; omitted, Stripe's default (300). */
  constructEvent: (payload: string, signature: string, secret: string, tolerance?: number) => Promise<Stripe.Event>
  createBillingPortalSession?: (customerId: string, options?: { returnUrl?: string }) => Promise<Stripe.BillingPortal.Session>
  listInvoices?: (customerId: string, options?: { limit?: number }) => Promise<Stripe.Invoice[]>
  updateSubscriptionQuantity?: (subscriptionId: string, quantity: number, options?: DriverQuantityUpdateOptions) => Promise<Stripe.Subscription>
  applyCoupon?: (subscriptionId: string, couponId: string, options?: DriverCouponOptions) => Promise<Stripe.Subscription>
}

const CAPABILITIES: ReadonlySet<PaymentOperation> = new Set<PaymentOperation>([
  'customers',
  'charge',
  'createPayment',
  'refund',
  'checkout',
  'paymentMethods',
  'subscriptions',
  'webhooks',
  'billingPortal',
  'invoices',
  'subscriptionQuantity',
  'coupons',
  'idempotentRefunds',
])

/**
 * A PaymentIntent's status in our terms. `requires_capture` is authorised but
 * not yet captured - no money has moved - so it is still `processing`.
 */
export function stripePaymentStatus(intent: Pick<Stripe.PaymentIntent, 'status' | 'last_payment_error'>): PaymentStatus {
  switch (intent.status) {
    case 'succeeded':
      return 'succeeded'
    case 'canceled':
      return 'canceled'
    case 'requires_action':
      return 'requires_action'
    case 'processing':
    case 'requires_capture':
      return 'processing'
    default:
      // requires_payment_method after a decline carries the decline.
      return intent.last_payment_error ? 'failed' : 'requires_payment_method'
  }
}

/**
 * What one `charge.refunded` refunded. The charge carries the running total,
 * so a second partial refund would otherwise be counted as the first plus
 * itself; the event's `previous_attributes` holds the total before it.
 */
/**
 * Decimal places Stripe's `amount` has beyond (or short of) the ISO 4217
 * minor unit a {@link Money} is in, for the currencies where the two disagree
 * (https://docs.stripe.com/currencies): ISK and UGX are written as two-decimal
 * amounts though ISO gives them none (5 ISK is 500), and MGA is zero-decimal
 * though ISO gives it two. Every other currency's amounts are the same.
 */
const STRIPE_DECIMAL_SHIFT: Readonly<Record<string, number>> = { isk: 2, ugx: 2, mga: -2 }

/**
 * A {@link Money} as Stripe's `amount`. Throws for an amount Stripe cannot
 * express, such as a fraction of an ariary, rather than charging a rounded one.
 */
export function toStripeAmount(money: Money): number {
  assertMoney(money)
  const shift = STRIPE_DECIMAL_SHIFT[money.currency.toLowerCase()] ?? 0

  if (shift >= 0) {
    const scaled = money.amount * 10 ** shift
    if (!Number.isSafeInteger(scaled))
      throw new RangeError(`Stripe amount overflows safe integer precision: ${money.amount} ${money.currency.toUpperCase()}`)

    return scaled
  }

  const divisor = 10 ** -shift
  if (money.amount % divisor !== 0)
    throw new TypeError(`Stripe charges whole ${money.currency.toUpperCase()} only, and ${money.amount} minor units is ${money.amount / divisor} ${money.currency.toUpperCase()}.`)

  return money.amount / divisor
}

/** Stripe's `amount` in `currency` as ISO 4217 minor units, the reverse of {@link toStripeAmount}. */
export function fromStripeAmount(amount: number, currency: string): Money {
  const shift = STRIPE_DECIMAL_SHIFT[currency.toLowerCase()] ?? 0
  // Stripe keeps the extra ISK and UGX decimals at 00, so this is exact.
  return { amount: shift >= 0 ? Math.round(amount / 10 ** shift) : amount * 10 ** -shift, currency }
}

interface StripeWebhookObject {
  id?: unknown
  payment_intent?: unknown
  amount?: unknown
  amount_total?: unknown
  amount_refunded?: unknown
  currency?: unknown
  client_reference_id?: string | null
  metadata?: { reference?: string | null }
  last_payment_error?: { message?: string | null }
  failure_reason?: string | null
}

export function refundedThisTime(charge: { amount_refunded?: unknown }, previous?: { amount_refunded?: unknown } | null): number | undefined {
  if (typeof charge.amount_refunded !== 'number' || !Number.isFinite(charge.amount_refunded))
    return undefined

  const before = typeof previous?.amount_refunded === 'number' && Number.isFinite(previous.amount_refunded)
    ? previous.amount_refunded
    : 0
  return Math.max(0, charge.amount_refunded - before)
}

function refundStatus(status: string | null): RefundStatus {
  if (status === 'succeeded' || status === 'failed' || status === 'canceled')
    return status

  return 'pending'
}

const SUBSCRIPTION_STATUSES = new Set<string>(['active', 'trialing', 'past_due', 'canceled', 'incomplete', 'unpaid', 'paused'])

function subscriptionStatus(status: Stripe.Subscription.Status): SubscriptionStatus {
  if (status === 'incomplete_expired')
    return 'canceled'

  return SUBSCRIPTION_STATUSES.has(status) ? status as SubscriptionStatus : 'unknown'
}

const INTERVALS = new Set<string>(['day', 'week', 'month', 'year'])

/**
 * When the current billing period ends, in Unix seconds.
 *
 * Read from the subscription's item: Stripe moved `current_period_end` there
 * in API 2025-03-31.basil, and the subscription no longer carries it. Reading
 * the subscription's own field left `ends_at` empty on every row stored since.
 */
export function subscriptionPeriodEnd(subscription: Stripe.Subscription): number | undefined {
  const item = subscription.items?.data?.[0] as (Stripe.SubscriptionItem & { current_period_end?: number }) | undefined
  const fromItem = item?.current_period_end
  if (typeof fromItem === 'number')
    return fromItem

  const legacy = (subscription as unknown as { current_period_end?: unknown }).current_period_end
  return typeof legacy === 'number' ? legacy : undefined
}

export function summarizeSubscription(subscription: Stripe.Subscription): SubscriptionSummary {
  const item = subscription.items?.data?.[0]
  const periodEnd = subscriptionPeriodEnd(subscription)
  const price = item?.price
  // The first invoice's confirmation secret, when it was expanded and the
  // subscription is still waiting on the payer (3-D Secure, a declined card).
  const invoice = subscription.latest_invoice
  const secret = invoice && typeof invoice === 'object' ? invoice.confirmation_secret?.client_secret : undefined
  return {
    id: subscription.id,
    status: subscriptionStatus(subscription.status),
    price: price
      ? {
          id: price.id,
          name: price.nickname ?? price.lookup_key ?? null,
          amount: typeof price.unit_amount === 'number' ? fromStripeAmount(price.unit_amount, price.currency) : null,
          interval: INTERVALS.has(price.recurring?.interval ?? '') ? price.recurring!.interval as SubscriptionPrice['interval'] : null,
        }
      : null,
    currentPeriodEnd: periodEnd ? new Date(periodEnd * 1000) : null,
    cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
    ...(secret && subscription.status === 'incomplete' ? { clientConfirmation: { provider: 'stripe' as const, clientSecret: secret } } : {}),
    raw: subscription,
  }
}

const EVENT_TYPES: Record<string, PaymentEventType> = {
  'payment_intent.succeeded': 'payment.succeeded',
  'payment_intent.payment_failed': 'payment.failed',
  'payment_intent.canceled': 'payment.canceled',
  'charge.refunded': 'refund.succeeded',
  'refund.failed': 'refund.failed',
  'checkout.session.completed': 'checkout.completed',
  'customer.subscription.created': 'subscription.created',
  'customer.subscription.updated': 'subscription.updated',
  'customer.subscription.deleted': 'subscription.canceled',
  'invoice.paid': 'invoice.paid',
  'invoice.payment_failed': 'invoice.payment_failed',
}

/** A Stripe PaymentMethod in our terms. */
export function toStoredPaymentMethod(method: Stripe.PaymentMethod, defaultId: string | null = null): StoredPaymentMethod {
  return {
    id: method.id,
    type: method.type,
    brand: method.card?.brand ?? null,
    last4: method.card?.last4 ?? null,
    expMonth: method.card?.exp_month ?? null,
    expYear: method.card?.exp_year ?? null,
    isDefault: method.id === defaultId,
    raw: method,
  }
}

function toPayment(intent: Stripe.PaymentIntent): PaymentResult {
  const status = stripePaymentStatus(intent)
  return {
    id: intent.id,
    status,
    amount: fromStripeAmount(intent.amount, intent.currency),
    ...(intent.client_secret && (status === 'requires_payment_method' || status === 'requires_action')
      ? { clientConfirmation: { provider: 'stripe' as const, clientSecret: intent.client_secret } }
      : {}),
    ...(intent.next_action?.redirect_to_url?.url ? { redirectUrl: intent.next_action.redirect_to_url.url } : {}),
    ...(intent.last_payment_error?.message ? { failureReason: intent.last_payment_error.message } : {}),
    raw: intent,
  }
}

export interface StripeDriverOptions {
  operations: StripeOperations
  /** The account webhook's signing secret. */
  webhookSecret?: string
  /** Seconds of clock skew a webhook signature may have. Defaults to Stripe's 300. */
  webhookTolerance?: number
}

export class StripeDriver implements PaymentDriver {
  readonly name = 'stripe'
  readonly capabilities: ReadonlySet<PaymentOperation> = CAPABILITIES
  private readonly ops: StripeOperations
  private readonly webhookSecret?: string
  private readonly webhookTolerance?: number

  constructor(options: StripeDriverOptions) {
    this.ops = options.operations
    this.webhookSecret = options.webhookSecret
    this.webhookTolerance = options.webhookTolerance
  }

  async customer(payer: Payer): Promise<Customer> {
    const customer = await this.ops.customer(payer)
    return { id: customer.id, email: customer.email ?? null, name: customer.name ?? null }
  }

  async charge(payer: Payer, amount: Money, paymentMethod: string, options: ChargeOptions = {}): Promise<PaymentResult> {
    assertMoney(amount)
    const customer = await this.ops.customer(payer)
    const intent = await this.ops.createIntent(payer, {
      amount: toStripeAmount(amount),
      currency: amount.currency.toLowerCase(),
      customer: customer.id,
      payment_method: paymentMethod,
      confirm: true,
      // A server-side charge has no page to redirect back to.
      automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
      off_session: true,
      ...(options.description ? { description: options.description } : {}),
      metadata: { ...options.metadata, ...(options.reference ? { reference: options.reference } : {}) },
    }, options.idempotencyKey)
    return toPayment(intent)
  }

  async createPayment(payer: Payer, amount: Money, options: CreatePaymentOptions = {}): Promise<PaymentResult> {
    assertMoney(amount)
    const customer = await this.ops.customer(payer)
    const intent = await this.ops.createIntent(payer, {
      amount: toStripeAmount(amount),
      currency: amount.currency.toLowerCase(),
      customer: customer.id,
      automatic_payment_methods: { enabled: true },
      ...(options.description ? { description: options.description } : {}),
      metadata: { ...options.metadata, ...(options.reference ? { reference: options.reference } : {}) },
    }, options.idempotencyKey)
    return toPayment(intent)
  }

  async refund(paymentId: string, options: RefundOptions = {}): Promise<RefundResult> {
    if (options.amount)
      assertMoney(options.amount, 'refund amount')
    const refund = await this.ops.refund(paymentId, {
      ...(options.amount ? { amount: toStripeAmount(options.amount) } : {}),
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    })
    return {
      id: refund.id,
      paymentId,
      status: refundStatus(refund.status),
      amount: fromStripeAmount(refund.amount, refund.currency),
      raw: refund,
    }
  }

  async checkout(payer: Payer, request: CheckoutRequest): Promise<CheckoutSession> {
    if (request.trialDays !== undefined && (!Number.isSafeInteger(request.trialDays) || request.trialDays < 1))
      throw new TypeError('trialDays is a whole number of days, at least 1.')
    if (request.trialDays && request.mode !== 'subscription')
      throw new TypeError('trialDays applies to a subscription checkout.')

    const customer = await this.ops.customer(payer)
    const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = request.lines.map((line) => {
      if ('price' in line) {
        if (line.quantity !== undefined && (!Number.isSafeInteger(line.quantity) || line.quantity < 1))
          throw new TypeError(`Checkout line quantity must be a positive safe integer (>= 1), got ${String(line.quantity)}`)

        return line.quantity === undefined ? { price: line.price } : { price: line.price, quantity: line.quantity }
      }

      if (!Number.isSafeInteger(line.quantity) || line.quantity < 1)
        throw new TypeError(`Checkout line "${line.name}" quantity must be a positive safe integer (>= 1), got ${String(line.quantity)}`)
      if (!request.currency)
        throw new TypeError('A checkout line priced with unitAmount needs the checkout\'s currency.')

      if (line.recurring) {
        if (request.mode !== 'subscription')
          throw new TypeError('Checkout line recurring pricing only applies to a subscription checkout.')
        if (!INTERVALS.has(line.recurring.interval))
          throw new TypeError(`Checkout line "${line.name}" recurring interval must be day, week, month, or year, got "${String(line.recurring.interval)}"`)
        if (line.recurring.intervalCount !== undefined && (!Number.isSafeInteger(line.recurring.intervalCount) || line.recurring.intervalCount < 1))
          throw new TypeError(`Checkout line "${line.name}" recurring intervalCount must be a positive safe integer (>= 1), got ${String(line.recurring.intervalCount)}`)
      }

      return {
        quantity: line.quantity,
        price_data: {
          currency: request.currency.toLowerCase(),
          unit_amount: toStripeAmount({ amount: line.unitAmount, currency: request.currency }),
          product_data: {
            name: line.name,
            ...(line.description ? { description: line.description } : {}),
          },
          ...(line.recurring
            ? {
                recurring: {
                  interval: line.recurring.interval,
                  ...(line.recurring.intervalCount !== undefined ? { interval_count: line.recurring.intervalCount } : {}),
                },
              }
            : {}),
        },
      }
    })

    let shippingCountries: string[] | undefined

    if (request.shippingAddressCollection !== undefined) {
      const rawCountries = request.shippingAddressCollection.allowedCountries
      if (!Array.isArray(rawCountries) || rawCountries.length === 0)
        throw new TypeError('shippingAddressCollection.allowedCountries must be a non-empty list of ISO 3166-1 alpha-2 country codes.')

      shippingCountries = rawCountries.map((code) => {
        const normalized = String(code ?? '').trim().toUpperCase()
        if (!/^[A-Z]{2}$/.test(normalized))
          throw new TypeError(`shippingAddressCollection country code must be a 2-letter ISO code, got "${String(code)}"`)

        return normalized
      })
    }

    // A session's metadata stays on the session. The payment or subscription
    // it creates carries its own, which is what their later webhooks read, so
    // the reference and metadata are copied there too.
    if (request.owner && request.mode !== 'subscription')
      throw new TypeError('owner applies to a subscription checkout.')

    const carried = {
      ...request.metadata,
      ...(request.reference ? { reference: request.reference } : {}),
      ...(request.owner ? { owner_type: request.owner.type.toLowerCase(), owner_id: String(request.owner.id) } : {}),
    }
    const hasCarried = Object.keys(carried).length > 0

    const session = await this.ops.createCheckout(payer, {
      customer: customer.id,
      mode: request.mode,
      success_url: request.successUrl,
      ...(request.cancelUrl ? { cancel_url: request.cancelUrl } : {}),
      ...(request.mode === 'setup' ? { currency: request.currency?.toLowerCase() } : { line_items: lineItems }),
      ...(request.reference ? { client_reference_id: request.reference } : {}),
      ...(request.metadata ? { metadata: request.metadata } : {}),
      ...(hasCarried && request.mode === 'payment' ? { payment_intent_data: { metadata: carried } } : {}),
      ...(request.mode === 'subscription' && (hasCarried || request.trialDays)
        ? { subscription_data: { ...(hasCarried ? { metadata: carried } : {}), ...(request.trialDays ? { trial_period_days: request.trialDays } : {}) } }
        : {}),
      ...(hasCarried && request.mode === 'setup' ? { setup_intent_data: { metadata: carried } } : {}),
      ...(request.allowPromotionCodes ? { allow_promotion_codes: true } : {}),
      ...(request.automaticTax ? { automatic_tax: { enabled: true } } : {}),
      ...(request.taxIdCollection ? { tax_id_collection: { enabled: true } } : {}),
      // Tax needs the payer's address, and a tax id its legal name: Stripe
      // keeps what is entered on the existing customer only when asked.
      ...(request.automaticTax || request.taxIdCollection ? { customer_update: { address: 'auto', name: 'auto' } } : {}),
      ...(request.paymentMethods?.length ? { allowed_payment_method_types: [...request.paymentMethods] as Stripe.Checkout.SessionCreateParams.AllowedPaymentMethodType[] } : {}),
      ...(shippingCountries?.length
        ? { shipping_address_collection: { allowed_countries: shippingCountries as Stripe.Checkout.SessionCreateParams.ShippingAddressCollection.AllowedCountry[] } }
        : {}),
    }, request.idempotencyKey)

    if (!session.url)
      throw new Error('Stripe returned a checkout session without a url.')

    return { id: session.id, url: session.url, expiresAt: session.expires_at ? new Date(session.expires_at * 1000) : null, raw: session }
  }

  async paymentMethods(payer: Payer): Promise<StoredPaymentMethod[]> {
    const customer = await this.ops.customer(payer)
    const defaultId = typeof customer.invoice_settings?.default_payment_method === 'string'
      ? customer.invoice_settings.default_payment_method
      : customer.invoice_settings?.default_payment_method?.id ?? null
    const methods = await this.ops.listPaymentMethods(customer.id)
    return methods.map(method => toStoredPaymentMethod(method, defaultId))
  }

  async removePaymentMethod(payer: Payer, paymentMethodId: string): Promise<void> {
    await this.ops.deletePaymentMethod(payer, paymentMethodId)
  }

  async subscribe(payer: Payer, price: string, options: { type?: string } = {}): Promise<SubscriptionSummary> {
    return summarizeSubscription(await this.ops.subscribe(payer, options.type ?? 'default', price))
  }

  async cancelSubscription(subscriptionId: string, options: { atPeriodEnd?: boolean } = {}): Promise<SubscriptionSummary> {
    return summarizeSubscription(await this.ops.cancelSubscription(subscriptionId, options.atPeriodEnd ?? false))
  }

  async subscriptions(payer: Payer): Promise<SubscriptionSummary[]> {
    const customer = await this.ops.customer(payer)
    return (await this.ops.listSubscriptions(customer.id)).map(summarizeSubscription)
  }

  async createBillingPortalSession(payer: Payer, options: { returnUrl?: string, subscriptionIds?: readonly string[] } = {}): Promise<BillingPortalSession> {
    if (!this.ops.createBillingPortalSession)
      throw new PaymentUnsupportedError(this.name, 'billingPortal', 'no createBillingPortalSession operation was provided')

    const customer = await this.ops.customer(payer)
    const session = await this.ops.createBillingPortalSession(customer.id, options.returnUrl ? { returnUrl: options.returnUrl } : {})
    if (!session.url)
      throw new Error('Stripe returned a billing portal session without a url.')

    return {
      id: session.id ?? null,
      url: session.url,
      raw: session,
    }
  }

  async listInvoices(payer: Payer, options: { limit?: number } = {}): Promise<DriverInvoice[]> {
    if (!this.ops.listInvoices)
      throw new PaymentUnsupportedError(this.name, 'invoices', 'no listInvoices operation was provided')
    if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1))
      throw new TypeError(`Invoice limit must be a positive safe integer (>= 1), got ${String(options.limit)}`)

    const customer = await this.ops.customer(payer)
    const invoices = await this.ops.listInvoices(customer.id, options)
    return invoices.map((invoice): DriverInvoice => {
      const currency = String(invoice.currency || 'usd').toLowerCase()
      const totalMinor = typeof invoice.total === 'number' ? invoice.total : (typeof invoice.amount_paid === 'number' ? invoice.amount_paid : 0)
      return {
        id: invoice.id,
        number: invoice.number ?? null,
        status: (invoice.status ?? 'draft') as DriverInvoiceStatus,
        created: new Date((invoice.created ?? 0) * 1000),
        total: fromStripeAmount(Math.max(0, totalMinor), currency),
        invoiceUrl: invoice.hosted_invoice_url ?? null,
        invoicePdf: invoice.invoice_pdf ?? null,
        raw: invoice,
      }
    })
  }

  async updateSubscriptionQuantity(subscriptionId: string, quantity: number, options: DriverQuantityUpdateOptions = {}): Promise<SubscriptionSummary> {
    if (!this.ops.updateSubscriptionQuantity)
      throw new PaymentUnsupportedError(this.name, 'subscriptionQuantity', 'no updateSubscriptionQuantity operation was provided')
    if (!Number.isSafeInteger(quantity) || quantity < 1)
      throw new TypeError(`Subscription quantity must be a positive safe integer (>= 1), got ${String(quantity)}`)

    return summarizeSubscription(await this.ops.updateSubscriptionQuantity(subscriptionId, quantity, options))
  }

  async applyCoupon(subscriptionId: string, couponId: string, options: DriverCouponOptions = {}): Promise<SubscriptionSummary> {
    if (!this.ops.applyCoupon)
      throw new PaymentUnsupportedError(this.name, 'coupons', 'no applyCoupon operation was provided')

    const trimmed = couponId.trim()
    if (!trimmed)
      throw new TypeError('Coupon id must be a non-empty string.')

    return summarizeSubscription(await this.ops.applyCoupon(subscriptionId, trimmed, options))
  }

  async verifyWebhook(request: WebhookRequest): Promise<PaymentEvent[]> {
    if (!this.webhookSecret)
      throw new WebhookNotConfiguredError('stripe', 'Stripe webhooks cannot be verified without the signing secret: set STRIPE_WEBHOOK_SECRET or payment.stripe.webhookSecret.')

    const signature = headerOf(request.headers, 'stripe-signature')
    if (!signature)
      throw new WebhookSignatureError('stripe', 'there is no Stripe-Signature header')

    let event: Stripe.Event

    try {
      event = await this.ops.constructEvent(request.payload, signature, this.webhookSecret, this.webhookTolerance)
    }
    catch (error) {
      throw new WebhookSignatureError('stripe', (error as Error).message)
    }

    const object = event.data.object as unknown as StripeWebhookObject
    // A charge or refund names the payment it belongs to; the event is about that payment.
    const isRefund = event.type === 'charge.refunded' || event.type === 'refund.failed'
    const reference = isRefund ? object.payment_intent ?? object.id : object.id
    const minor = event.type === 'charge.refunded'
      ? refundedThisTime(object, event.data.previous_attributes as { amount_refunded?: unknown } | null | undefined)
      : object.amount ?? object.amount_total
    const amount = typeof minor === 'number' && object.currency ? fromStripeAmount(minor, String(object.currency)) : null
    // Include cumulative refundedTotal on charge.refunded so commerce webhook
    // handlers compute the idempotent delta instead of double-counting refunds
    // that were already recorded by refundOrder().
    const refundedTotal = event.type === 'charge.refunded'
      && typeof object.amount_refunded === 'number'
      && Number.isFinite(object.amount_refunded)
      && object.currency
      ? fromStripeAmount(object.amount_refunded, String(object.currency))
      : undefined
    const reason = object.last_payment_error?.message ?? object.failure_reason ?? null
    return [{
      provider: this.name,
      id: event.id,
      type: EVENT_TYPES[event.type] ?? 'unknown',
      providerType: event.type,
      reference: typeof reference === 'string' ? reference : null,
      merchantReference: object.client_reference_id ?? object.metadata?.reference ?? null,
      amount,
      ...(refundedTotal ? { refundedTotal } : {}),
      // `charge.refunded` is about the charge and does not say which refund.
      ...(event.type === 'refund.failed' && typeof object.id === 'string' ? { refundId: object.id } : {}),
      reason,
      raw: event,
    }]
  }

  acknowledgeWebhook(): Response {
    return Response.json({ received: true })
  }
}
