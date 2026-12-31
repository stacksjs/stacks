import type { RefundOrderInput } from '@stacksjs/commerce'
import { refundWith, retryUnconfirmedRefunds } from '@stacksjs/commerce'
import { awaitConfig } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { configuredPaymentDriver, isPaymentDriverConfigured, paymentDriver } from '@stacksjs/payments'
import { Job } from '@stacksjs/queue'
import { jobDate, jobTablesExist } from '../Support'

export interface RetryUnconfirmedRefundsJobPayload {
  /** How long a refund may go unanswered before it is asked for again. Default 10. */
  olderThanMinutes?: number
  now?: Date | number
  /** Ask the gateway some other way than through the payment driver. */
  refundPayment?: NonNullable<RefundOrderInput['refundPayment']>
}

/** Through the provider that took the payment, which the app may have moved on from. */
const throughDriver = refundWith((provider) => {
  const name = provider ?? configuredPaymentDriver()
  if (!isPaymentDriverConfigured(name))
    throw new Error(`The payment was taken by ${name}, which has no credentials here`)

  return paymentDriver(name)
})

/** Refunds a person was already told about, so a run every ten minutes says it once. */
const reported = new Set<number>()

function reportOnce(ids: number[], message: string): void {
  const fresh = ids.filter(id => !reported.has(id))
  for (const id of fresh)
    reported.add(id)
  if (fresh.length > 0)
    log.warn(`[commerce] refund record(s) ${fresh.join(', ')} ${message}`)
}

/**
 * Ask the payment provider again about refunds it never answered for: a
 * timeout, or a process that died while refunding. Each goes out under its own
 * idempotency key, so a refund that was made is confirmed, not made twice. A
 * provider that takes no such key is never asked again.
 *
 * Does nothing without the commerce tables or a payment provider. The framework
 * schedules it every ten minutes while commerce is enabled.
 */
export default new Job({
  name: 'Commerce/RetryUnconfirmedRefundsJob',
  description: 'Settle refunds whose outcome at the payment provider is unknown',
  queue: 'default',
  tries: 1,

  async handle(payload?: RetryUnconfirmedRefundsJobPayload) {
    const nothing = { settled: [], failed: [], unconfirmed: [], tooOld: [], skipped: true }
    // Read before the app's config has loaded, a provider looks like it has no credentials.
    await awaitConfig()

    if (!payload?.refundPayment && !isPaymentDriverConfigured()) {
      log.debug('[commerce] RetryUnconfirmedRefundsJob skipped: no payment provider configured')
      return nothing
    }

    if (!await jobTablesExist('refunds', 'orders', 'payments')) {
      log.debug('[commerce] RetryUnconfirmedRefundsJob skipped: commerce tables not migrated yet')
      return nothing
    }

    const result = await retryUnconfirmedRefunds({
      refundPayment: payload?.refundPayment ?? throughDriver,
      olderThanMinutes: payload?.olderThanMinutes,
      now: jobDate(payload?.now),
    })
    if (result.settled.length > 0)
      log.info(`[commerce] settled ${result.settled.length} refund(s) the payment provider had not answered for`)
    if (result.failed.length > 0)
      log.warn(`[commerce] refund record(s) ${result.failed.join(', ')} were turned down by the payment provider; their amount can be refunded again`)
    reportOnce(result.tooOld, 'were never confirmed and are too old to repeat. Look them up at the payment provider and record each outcome with orders.resolveRefund(id, \'succeeded\' | \'failed\')')
    return result
  },
})
