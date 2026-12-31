
import type { UserModel } from '@stacksjs/orm'
import type Stripe from 'stripe'
import { config } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { stripe } from '../drivers/stripe'
import { manageCustomer } from './customer'
import { freshIdempotencyKey } from '../idempotency'

function defaultCurrency(): string {
  // Source order: config.payment.currency → STRIPE_CURRENCY env → 'usd'.
  // Hard-coding USD silently broke EU/GB merchants who shipped a config
  // setting that the framework never read.
  const cfg = (config as { payment?: { currency?: string }, billing?: { currency?: string } }) || {}
  const fromConfig = cfg.payment?.currency || cfg.billing?.currency
  return (fromConfig || process.env.STRIPE_CURRENCY || 'usd').toLowerCase()
}

export interface ManageCharge {
  createPayment: (user: UserModel, amount: number, options: Stripe.PaymentIntentCreateParams) => Promise<Stripe.Response<Stripe.PaymentIntent>>
  findPayment: (id: string) => Promise<Stripe.PaymentIntent | null>
  refund: (paymentIntentId: string, options?: Stripe.RefundCreateParams) => Promise<Stripe.Response<Stripe.Refund>>
  charge: (user: UserModel, amount: number, paymentMethod: string, options: Stripe.PaymentIntentCreateParams) => Promise<Stripe.Response<Stripe.PaymentIntent>>
}

export const manageCharge: ManageCharge = (() => {
  async function createPayment(user: UserModel, amount: number, options: Stripe.PaymentIntentCreateParams): Promise<Stripe.Response<Stripe.PaymentIntent>> {
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new TypeError(`[payments/charge] amount must be a positive safe integer in minor units, got ${String(amount)}`)
    }

    const defaultOptions: Stripe.PaymentIntentCreateParams = {
      currency: defaultCurrency(),
      amount,
    }

    if (manageCustomer.hasStripeId(user)) {
      defaultOptions.customer = user.stripe_id ?? undefined
    }

    // Keep the validated amount authoritative so caller options cannot silently inject 0/negative/NaN.
    const mergedOptions: Stripe.PaymentIntentCreateParams = { ...defaultOptions, ...options, amount }

    // Fresh key per createPayment invocation — each call is a new
    // charge intent, but a single network retry within one call
    // benefits from Stripe-side in-flight idempotency
    // (stacksjs/stacks#1876 X-1). Callers that want deterministic
    // idempotency across retries should pass their own
    // `metadata.requestId` and call `stripe.paymentIntents.create`
    // directly with their own key.
    return await stripe.paymentIntents.create(mergedOptions, {
      idempotencyKey: freshIdempotencyKey('payment_intent.create', user.id, amount),
    })
  }

  async function findPayment(id: string): Promise<Stripe.PaymentIntent | null> {
    try {
      const stripePaymentIntent = await stripe.paymentIntents.retrieve(id)
      return stripePaymentIntent
    }
    catch (error) {
      log.error(error)

      return null
    }
  }

  async function refund(
    paymentIntentId: string,
    options: Stripe.RefundCreateParams & { idempotencyKey?: string } = {},
  ): Promise<Stripe.Response<Stripe.Refund>> {
    if (!paymentIntentId || typeof paymentIntentId !== 'string') {
      throw new Error('[payments/refund] paymentIntentId is required')
    }

    // Validate refund amount against the original charge if specified.
    // Stripe will reject `amount > charged` with a 400, but the error
    // message is generic ("Refund amount cannot exceed amount captured")
    // and doesn't tell the caller what the actual limit was.
    if (options.amount != null) {
      if (typeof options.amount !== 'number' || !Number.isFinite(options.amount) || options.amount <= 0) {
        throw new Error('[payments/refund] amount must be a positive finite number')
      }

      const original = await stripe.paymentIntents.retrieve(paymentIntentId)
      const captured = typeof original.amount_received === 'number'
        ? original.amount_received
        : original.amount

      if (captured === 0) {
        throw new Error('[payments/refund] PaymentIntent has no captured amount (amount_received === 0)')
      }

      if (typeof captured === 'number' && options.amount > captured) {
        throw new Error(`[payments/refund] amount ${options.amount} exceeds captured amount ${captured}`)
      }
    }

    const { idempotencyKey, ...rest } = options
    const refundParams: Stripe.RefundCreateParams = {
      payment_intent: paymentIntentId,
      ...rest,
    }

    // For full refunds, a deterministic key safely collapses duplicate retries.
    // For partial refunds, generate a fresh per-call key unless the caller supplies one
    // so two legitimate equal-amount partial refunds are never silently collapsed.
    const requestOptions = {
      idempotencyKey: idempotencyKey
        || (rest.amount != null
          ? freshIdempotencyKey('refund.partial', paymentIntentId, rest.amount)
          : `refund:${paymentIntentId}:full`),
    }

    return await stripe.refunds.create(refundParams, requestOptions)
  }

  async function charge(user: UserModel, amount: number, paymentMethod: string, options: Stripe.PaymentIntentCreateParams): Promise<Stripe.Response<Stripe.PaymentIntent>> {
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new TypeError(`[payments/charge] amount must be a positive safe integer in minor units, got ${String(amount)}`)
    }

    const defaultOptions: Stripe.PaymentIntentCreateParams = {
      confirmation_method: 'automatic',
      confirm: true,
      payment_method: paymentMethod,
      currency: defaultCurrency(),
      amount,
    }

    const mergedOptions: Stripe.PaymentIntentCreateParams = { ...defaultOptions, ...options, amount }

    const payment = await createPayment(user, amount, mergedOptions)

    return payment
  }

  return { createPayment, charge, findPayment, refund }
})()
