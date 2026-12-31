import type Stripe from 'stripe'
import type { CurrencyCode } from './driver/types'

/**
 * What a Checkout Session webhook means for the thing it was paying for.
 *
 * Four event types and a `payment_status` combine into the four states a
 * handler acts on, and getting the combination wrong is how an order ships
 * unpaid or a member waits forever:
 *
 * | Event                                      | `payment_status`                | Outcome      |
 * |--------------------------------------------|---------------------------------|--------------|
 * | `checkout.session.completed`               | `paid` / `no_payment_required`  | `paid`       |
 * | `checkout.session.completed`               | `unpaid`                        | `processing` |
 * | `checkout.session.async_payment_succeeded` | `paid`                          | `paid`       |
 * | `checkout.session.async_payment_failed`    | any                             | `failed`     |
 * | `checkout.session.expired`                 | any                             | `expired`    |
 *
 * `processing` is a delayed method (SEPA Direct Debit, Bacs, ACH, a bank
 * redirect): the buyer finished, the money has not arrived, and one of the
 * async events follows in a few days. Fulfil on `paid` only.
 * Only `payment` and `subscription` sessions have payment outcomes. Setup
 * sessions save a payment method and report `no_payment_required` even before
 * a purchase exists; they and unknown modes return null.
 *
 * Every other event type is `null`, so a handler can call this first and
 * return early. It reads only the event; verify the signature and match the
 * session to your own record (its id or `client_reference_id`) before acting.
 */
export type CheckoutOutcomeStatus = 'paid' | 'processing' | 'failed' | 'expired'
export type CheckoutOutcomeMode = 'payment' | 'subscription'

export interface CheckoutShippingAddress {
  line1: string | null
  line2: string | null
  city: string | null
  state: string | null
  postalCode: string | null
  country: string | null
}

export interface CheckoutShippingDetails {
  name: string | null
  address: CheckoutShippingAddress
  /** Single-line comma-joined shipping summary suitable for labels or storage. */
  formatted: string
}

export interface CheckoutOutcome {
  status: CheckoutOutcomeStatus
  /** The event's session, as sent. */
  session: Stripe.Checkout.Session
  sessionId: string
  /** `client_reference_id`, the id of your record the session was opened for. */
  reference: string | null
  /** The PaymentIntent of a `mode: 'payment'` session, expanded or not. */
  paymentIntentId: string | null
  /** The subscription a `mode: 'subscription'` session created. */
  subscriptionId: string | null
  customerId: string | null
  mode: CheckoutOutcomeMode
  /** `amount_total` in minor units, and its currency (lower case). */
  amountTotal: number | null
  currency: CurrencyCode | null
  metadata: Record<string, string>
  /** Normalized shipping details collected by Stripe Checkout, if any. */
  shipping: CheckoutShippingDetails | null
}

const PAID: readonly string[] = ['paid', 'no_payment_required']

function idOf(value: unknown): string | null {
  if (typeof value === 'string') return value || null
  if (value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string') return (value as { id: string }).id || null

  return null
}

function cleanField(value: unknown): string | null {
  if (typeof value !== 'string') return null

  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Extract shipping details from a Stripe Checkout Session across Stripe API
 * versions: `collected_information.shipping_details` (2025-03-31.basil+),
 * legacy `shipping_details`, or `customer_details.address` as fallback.
 */
export function checkoutShippingDetails(session: unknown): CheckoutShippingDetails | null {
  if (!session || typeof session !== 'object') return null

  const record = session as Record<string, unknown>
  const collected = record.collected_information && typeof record.collected_information === 'object'
    ? (record.collected_information as Record<string, unknown>).shipping_details
    : null
  const legacyShipping = record.shipping_details
  const customerDetails = record.customer_details && typeof record.customer_details === 'object'
    ? record.customer_details as Record<string, unknown>
    : null

  const candidate = (collected && typeof collected === 'object' ? collected : null)
    ?? (legacyShipping && typeof legacyShipping === 'object' ? legacyShipping : null)
    ?? customerDetails

  if (!candidate || typeof candidate !== 'object') return null

  const shippingObj = candidate as Record<string, unknown>
  const rawAddress = shippingObj.address && typeof shippingObj.address === 'object'
    ? shippingObj.address as Record<string, unknown>
    : null
  if (!rawAddress) return null

  const name = cleanField(shippingObj.name) ?? cleanField(customerDetails?.name)
  const address: CheckoutShippingAddress = {
    line1: cleanField(rawAddress.line1),
    line2: cleanField(rawAddress.line2),
    city: cleanField(rawAddress.city),
    state: cleanField(rawAddress.state),
    postalCode: cleanField(rawAddress.postal_code),
    country: cleanField(rawAddress.country)?.toUpperCase() ?? null,
  }

  const cityPostal = [address.postalCode, address.city].filter(Boolean).join(' ')
  const addressParts = [address.line1, address.line2, cityPostal || null, address.state, address.country].filter(Boolean)
  if (addressParts.length === 0) return null

  const formatted = [name, ...addressParts].filter(Boolean).join(', ')
  return { name, address, formatted }
}

/**
 * Read a `checkout.session.*` event into the outcome it stands for, or null
 * for any other event (and for `completed` with a status Stripe may add later).
 *
 * @example
 * const outcome = checkoutOutcome(event)
 * if (!outcome || outcome.metadata.order_id == null) return
 * if (outcome.status === 'paid') await fulfil(outcome.reference, outcome.paymentIntentId)
 * else if (outcome.status === 'failed' || outcome.status === 'expired') await release(outcome.reference)
 */
export function checkoutOutcome(event: { type: string, data?: { object?: unknown } } | null | undefined): CheckoutOutcome | null {
  if (!event || typeof event.type !== 'string' || !event.type.startsWith('checkout.session.')) return null

  const session = event.data?.object as Stripe.Checkout.Session | undefined
  if (!session || typeof session !== 'object' || typeof session.id !== 'string') return null
  if (session.mode !== 'payment' && session.mode !== 'subscription') return null

  const paymentStatus = String(session.payment_status ?? '')
  let status: CheckoutOutcomeStatus | null = null

  switch (event.type) {
    case 'checkout.session.completed':
      status = PAID.includes(paymentStatus) ? 'paid' : paymentStatus === 'unpaid' ? 'processing' : null
      break
    case 'checkout.session.async_payment_succeeded':
      status = PAID.includes(paymentStatus) ? 'paid' : 'processing'
      break
    case 'checkout.session.async_payment_failed':
      status = 'failed'
      break
    case 'checkout.session.expired':
      status = 'expired'
      break
  }

  if (!status) return null

  return {
    status,
    session,
    sessionId: session.id,
    reference: session.client_reference_id ?? null,
    paymentIntentId: idOf(session.payment_intent),
    subscriptionId: idOf(session.subscription),
    customerId: idOf(session.customer),
    mode: session.mode as 'payment' | 'subscription',
    amountTotal: Number.isFinite(session.amount_total) ? Number(session.amount_total) : null,
    currency: session.currency ? String(session.currency).toLowerCase() : null,
    metadata: (session.metadata ?? {}) as Record<string, string>,
    shipping: checkoutShippingDetails(session),
  }
}
