import { Action } from '@stacksjs/actions/runtime'

import { coupons } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'

import { response } from '@stacksjs/router'
import { commerceCouponBoundsError, commerceIdentifier, commerceNotFound } from './commerce-action'
import { couponInputError } from './CouponInput'

export default new Action({
  name: 'Coupon Update',
  description: 'Coupon Update ORM Action',
  method: 'PATCH',
  model: Coupon,
  async handle(request: RequestInstance) {
    const identifier = commerceIdentifier(request, 'Coupon')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

    await request.validate()

    const coupon = await coupons.fetchById(id)
    if (!coupon)
      return commerceNotFound('Coupon', id)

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

    // fetchById returns camelCase, while bounds checks read database column names.
    const existing = toSnakeCaseKeys(coupon)
    // An explicit null clears a date, so don't fall back to its saved value.
    if (data.start_date === null)
      existing.start_date = null
    if (data.end_date === null)
      existing.end_date = null
    const boundsError = commerceCouponBoundsError(request, existing)
    if (boundsError)
      return boundsError

    const model = await coupons.update(id, data)
    if (!model)
      return commerceNotFound('Coupon', id)

    return response.json(model)
  },
})
