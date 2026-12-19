import { Action } from '@stacksjs/actions/runtime'
import { products } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceAliasError, commerceIdentifier, commerceNotFound, commerceReviewError } from './commerce-action'

export default new Action({
  name: 'Review Update',
  description: 'Updates a product review through the native commerce module.',
  method: 'PATCH',
  model: Review,
  async handle(request: RequestInstance) {
    const identifier = commerceIdentifier(request, 'Review')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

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
      // Approving is what a moderator does here. Whether the purchase was
      // verified is not theirs to say: the storefront reads that from the
      // customer's order when the review is submitted.
      'is_approved',
      'isApproved',
      'is_featured',
      'isFeatured',
      'purchase_date',
      'purchaseDate',
      'images',
    ]))
    const aliasError = commerceAliasError(request, ['purchase_date', 'is_approved', 'is_featured'], ['product_id', 'customer_id', 'order_id'])
    if (aliasError)
      return aliasError
    if ('rating' in data || 'title' in data || 'content' in data) {
      const existing = await products.reviews.fetchById(id)
      if (!existing)
        return commerceNotFound('Review', id)
      const reviewError = commerceReviewError({ ...existing, ...data })
      if (reviewError)
        return reviewError
    }
    const model = await products.reviews.update(id, data)
    if (!model)
      return commerceNotFound('Review', id)

    return response.json(model)
  },
})
