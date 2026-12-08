import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { payments } from '@stacksjs/commerce'
import { log } from '@stacksjs/logging'
import { response } from '@stacksjs/router'
import { normalizePaymentRecord } from './payment-records'

export default new Action({
  name: 'PaymentRefundAction',
  description: 'Transactionally records a processor-confirmed payment refund.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const rawId = String(request.getParam('id') ?? '').trim()
    const id = /^[1-9]\d*$/.test(rawId) ? Number(rawId) : Number.NaN
    if (!Number.isSafeInteger(id) || id <= 0)
      return response.notFound('Payment not found')

    const rawAmount = request.get('amount') as unknown
    const amount = typeof rawAmount === 'number'
      ? (Number.isSafeInteger(rawAmount) ? rawAmount : Number.NaN)
      : typeof rawAmount === 'string' && /^[1-9]\d*$/.test(rawAmount.trim())
        ? Number(rawAmount.trim())
        : Number.NaN
    if (!Number.isSafeInteger(amount) || amount <= 0)
      return response.json({ message: 'Refund amount must be a positive integer in minor units' }, 422)

    try {
      const payment = await payments.recordRefund(id, amount)
      return { record: normalizePaymentRecord(payment) }
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('not found'))
        return response.notFound(message)
      if (message.includes('cannot be refunded') || message.includes('exceeds the remaining'))
        return response.badRequest(message)

      log.error('[dashboard:payments] Failed to record refund', { id, error })
      return response.error('Unable to record the refund.', 500)
    }
  },
})
