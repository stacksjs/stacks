import { Action } from '@stacksjs/actions/runtime'
import { payments } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceAliasError, commerceMinorAmountError, commercePaymentError, normalizeCommerceCurrency } from './commerce-action'

export default new Action({
  name: 'Payment Store',
  description: 'Payment Store ORM Action',
  method: 'POST',
  model: Payment,
  async handle(request: RequestInstance) {
    await request.validate()

    const error = commercePaymentError(request)
      ?? commerceMinorAmountError(request, 'amount', 'Amount', { required: true, min: 1 })
      ?? commerceAliasError(request, ['reference_number', 'card_last_four', 'card_brand', 'billing_email', 'transaction_id', 'payment_provider'], ['order_id', 'customer_id'])
    if (error)
      return error

    const data = toSnakeCaseKeys(request.only([
      'order_id',
      'orderId',
      'customer_id',
      'customerId',
      'amount',
      'method',
      'status',
      'currency',
      'reference_number',
      'referenceNumber',
      'card_last_four',
      'cardLastFour',
      'card_brand',
      'cardBrand',
      'billing_email',
      'billingEmail',
      'transaction_id',
      'transactionId',
      'payment_provider',
      'paymentProvider',
      'notes',
    ]))
    const fieldError = normalizeCommerceCurrency(data)
    if (fieldError)
      return fieldError

    const model = await payments.store(data as Parameters<typeof payments.store>[0])

    return response.json(model)
  },
})
