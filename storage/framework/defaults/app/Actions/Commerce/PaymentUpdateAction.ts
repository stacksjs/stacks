import { Action } from '@stacksjs/actions/runtime'
import { payments } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceAliasError, commerceIdentifier, commerceMinorAmountError, commerceNotFound, commercePaymentError, normalizeCommerceCurrency } from './commerce-action'

export default new Action({
  name: 'Payment Update',
  description: 'Payment Update ORM Action',
  method: 'PATCH',
  model: Payment,
  async handle(request: RequestInstance) {
    const identifier = commerceIdentifier(request, 'Payment')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

    await request.validate()

    const error = commercePaymentError(request)
      ?? commerceMinorAmountError(request, 'amount', 'Amount', { required: request.get('amount') !== undefined, min: 1 })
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

    const model = await payments.update(id, data as Parameters<typeof payments.update>[1])
    if (!model)
      return commerceNotFound('Payment', id)

    return response.json(model)
  },
})
