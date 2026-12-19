import { Action } from '@stacksjs/actions/runtime'

import { coupons } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'

import { response } from '@stacksjs/router'
import { commerceCouponBoundsError } from './commerce-action'
import { couponInputError } from './CouponInput'

export default new Action({
  name: 'Coupon Store',
  description: 'Coupon Store ORM Action',
  method: 'POST',
  model: Coupon,
  async handle(request) {
    await request.validate()

    const data = toSnakeCaseKeys(request.only([
      'product_id',
      'productId',
      'code',
      'description',
      'status',
      'is_active',
      'isActive',
      'discount_type',
      'discountType',
      'discount_value',
      'discountValue',
      'min_order_amount',
      'minOrderAmount',
      'max_discount_amount',
      'maxDiscountAmount',
      'free_product_id',
      'freeProductId',
      'usage_limit',
      'usageLimit',
      'start_date',
      'startDate',
      'end_date',
      'endDate',
    ]))

    const inputError = couponInputError(request, data)
    if (inputError)
      return inputError

    const boundsError = commerceCouponBoundsError(request)
    if (boundsError)
      return boundsError

    const model = await coupons.store(data)

    return response.json(model)
  },
})
