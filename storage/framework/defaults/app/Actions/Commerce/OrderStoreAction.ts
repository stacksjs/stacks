import { Action } from '@stacksjs/actions/runtime'

import { orders } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'

import { response } from '@stacksjs/router'
import { commerceOrderError, normalizeOrderFields } from './commerce-action'

export default new Action({
  name: 'Order Store',
  description: 'Order Store ORM Action',
  method: 'POST',
  model: Order,
  async handle(request: RequestInstance) {
    await request.validate()

    const validationError = commerceOrderError(request, true)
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
    const fieldError = normalizeOrderFields(data)
    if (fieldError)
      return fieldError

    const model = await orders.store(data)

    return response.json(model)
  },
})
