import { Action } from '@stacksjs/actions/runtime'

import { orders } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'

import { response } from '@stacksjs/router'
import { commerceMinorAmountAliasError, commerceOrderStatusError } from './commerce-action'

export default new Action({
  name: 'Order Store',
  description: 'Order Store ORM Action',
  method: 'POST',
  model: Order,
  async handle(request: RequestInstance) {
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

    const model = await orders.store(data)

    return response.json(model)
  },
})
