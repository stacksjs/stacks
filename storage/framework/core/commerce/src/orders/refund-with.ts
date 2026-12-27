import type { PaymentDriver, RefundOptions } from '@stacksjs/payments'
import type { RefundOrderInput } from './refund'
import { config } from '@stacksjs/config'
import { RefundNotMadeError } from './refund'

/** The reasons a provider takes. Ours are free text, and stay on the refund record. */
const PROVIDER_REASONS: ReadonlyArray<NonNullable<RefundOptions['reason']>> = ['duplicate', 'fraudulent', 'requested_by_customer']

/**
 * A `refundPayment` for `refundOrder()` that refunds through a
 * `@stacksjs/payments` driver, under the refund's own idempotency key. The
 * same refund always makes the same request, so the default
 * `Commerce/RetryUnconfirmedRefundsJob` can repeat one that was never
 * answered.
 *
 * Pass a function to choose the driver by the provider that took the payment.
 *
 * ```ts
 * await orders.refundOrder({ orderId, refundPayment: orders.refundWith(paymentDriver()) })
 * ```
 *
 * A repeat is refused, with the refund left unconfirmed, where the provider
 * would not recognise it (Paddle, Lemon Squeezy): it could refund twice.
 */
export function refundWith(driver: PaymentDriver | ((provider: string | null) => PaymentDriver)): NonNullable<RefundOrderInput['refundPayment']> {
  return async (request) => {
    // Account credit is not the provider's to give back.
    if (request.cashAmountCents <= 0)
      return

    if (!request.transactionId) {
      const message = `Payment ${request.paymentId ?? '(none)'} of order ${request.orderId} has no provider reference to refund`
      // A repeat may follow a refund made some other way.
      throw request.repeated ? new Error(message) : new RefundNotMadeError(message)
    }

    const through = typeof driver === 'function' ? driver(request.paymentProvider) : driver
    if (request.repeated && !through.capabilities.has('idempotentRefunds'))
      throw new Error(`${through.name} does not recognise a repeated refund, so asking again could refund twice. Look it up there and record the outcome with resolveRefund()`)

    const currency = request.currency ?? (config as { commerce?: { currency?: string } }).commerce?.currency ?? 'USD'
    const reason = PROVIDER_REASONS.find(known => known === request.reason)
    const result = await through.refund(request.transactionId, {
      amount: { amount: request.cashAmountCents, currency: currency.toLowerCase() },
      ...(reason ? { reason } : {}),
      idempotencyKey: request.idempotencyKey,
    })
    return { refundId: result.id, status: result.status, raw: result.raw }
  }
}
