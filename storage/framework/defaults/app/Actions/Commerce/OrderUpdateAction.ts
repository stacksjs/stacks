import { Action } from '@stacksjs/actions/runtime'

import { InvalidOrderTransitionError, orders } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'

import { response } from '@stacksjs/router'
import { commerceIdentifier, commerceMinorAmountAliasError, commerceNotFound, commerceOrderStatusError } from './commerce-action'

export default new Action({
  name: 'Order Update',
  description: 'Order Update ORM Action',
  method: 'PATCH',
  model: Order,
  async handle(request: RequestInstance) {
    const identifier = commerceIdentifier(request, 'Order')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

    await request.validate()

    const validationError = commerceOrderStatusError(request)
      ?? commerceMinorAmountAliasError(request, ['total_amount', 'totalAmount'], 'Total amount')
      ?? commerceMinorAmountAliasError(request, ['tax_amount', 'taxAmount'], 'Tax amount')
      ?? commerceMinorAmountAliasError(request, ['discount_amount', 'discountAmount'], 'Discount amount')
      ?? commerceMinorAmountAliasError(request, ['delivery_fee', 'deliveryFee'], 'Delivery fee')
      ?? commerceMinorAmountAliasError(request, ['tip_amount', 'tipAmount'], 'Tip amount')
    if (validationError)
      return validationError
    const data = toSnakeCaseKeys(request.only([
      'customer_id',
      'customerId',
      'coupon_id',
      'couponId',
      'status',
      'total_amount',
      'totalAmount',
      'currency',
      'tax_amount',
      'taxAmount',
      'discount_amount',
      'discountAmount',
      'delivery_fee',
      'deliveryFee',
      'tip_amount',
      'tipAmount',
      'order_type',
      'orderType',
      'delivery_address',
      'deliveryAddress',
      'special_instructions',
      'specialInstructions',
      'estimated_delivery_time',
      'estimatedDeliveryTime',
      'delivery_latitude',
      'deliveryLatitude',
      'delivery_longitude',
      'deliveryLongitude',
      'applied_coupon_id',
      'appliedCouponId',
    ]))

    let model: unknown
    try {
      model = await orders.update(id, data)
    }
    catch (error) {
      if (error instanceof InvalidOrderTransitionError)
        return response.json({ message: error.message, errors: { status: [error.message] } }, 422)
      throw error
    }
    if (!model)
      return commerceNotFound('Order', id)

    return response.json(model)
  },
})
