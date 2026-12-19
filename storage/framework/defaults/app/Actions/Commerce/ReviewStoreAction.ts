import { Action } from '@stacksjs/actions/runtime'
import { products } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceAliasError, commerceReviewError } from './commerce-action'

export default new Action({
  name: 'Review Store',
  description: 'Creates a product review through the native commerce module.',
  method: 'POST',
  model: Review,
  async handle(request: RequestInstance) {
    await request.validate()

    const data = toSnakeCaseKeys(request.only([
      'product_id',
      'productId',
      'customer_id',
      'customerId',
      'order_id',
      'orderId',
      'rating',
      'title',
      'content',
      'purchase_date',
      'purchaseDate',
      'images',
    ]))
    const aliasError = commerceAliasError(request, ['purchase_date'], ['product_id', 'customer_id', 'order_id'])
    if (aliasError)
      return aliasError
    const reviewError = commerceReviewError(data)
    if (reviewError)
      return reviewError
    const model = await products.reviews.store(data)

    return response.json(model)
  },
})
