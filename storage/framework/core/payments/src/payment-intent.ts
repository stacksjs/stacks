import type Stripe from 'stripe'

type CapturedCharge = Pick<Stripe.Charge,
  'livemode' | 'currency' | 'paid' | 'captured' | 'disputed' | 'refunded' | 'amount_captured' | 'amount_refunded'>
  & { payment_intent: string | { id: string } | null }

type CaptureIntent = Pick<Stripe.PaymentIntent, 'id' | 'livemode' | 'currency' | 'amount' | 'amount_received' | 'status'>
  & { latest_charge: string | CapturedCharge | null }

/**
 * Check a freshly retrieved Stripe intent with latest_charge expanded.
 * The caller still matches the intent to its order, amount, currency and payee.
 */
export function isFullyCapturedPayment(intent: CaptureIntent, expectedLive: boolean): boolean {
  const charge = intent.latest_charge
  if (!charge || typeof charge === 'string' || typeof expectedLive !== 'boolean')
    return false

  const owner = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id
  return Boolean(intent.id) && owner === intent.id && intent.status === 'succeeded'
    && intent.livemode === expectedLive && charge.livemode === expectedLive
    && Number.isSafeInteger(intent.amount) && intent.amount > 0 && intent.amount_received === intent.amount
    && charge.currency === intent.currency && charge.amount_captured === intent.amount
    && charge.paid === true && charge.captured === true && charge.disputed === false
    && charge.refunded === false && charge.amount_refunded === 0
}

type Instrument = { fingerprint?: string | null }

/** Return the provider's opaque card or SEPA fingerprint, if the payment method was expanded. */
export function paymentInstrumentFingerprint(intent: {
  payment_method?: string | null | { card?: Instrument | null, sepa_debit?: Instrument | null }
}): string | null {

  const method = intent.payment_method
  if (!method || typeof method === 'string')
    return null

  const fingerprint = method.card?.fingerprint ?? method.sepa_debit?.fingerprint
  return typeof fingerprint === 'string' && fingerprint.trim() ? fingerprint : null
}
