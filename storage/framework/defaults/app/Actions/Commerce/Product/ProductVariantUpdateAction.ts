import { Action } from '@stacksjs/actions/runtime'
import { products } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceIdentifier, commerceNotFound } from '../commerce-action'
import { variantInputError } from './product-input'

export default new Action({
  name: 'ProductVariant Update',
  description: 'Updates a product variant through the native commerce module.',
  method: 'PATCH',
  model: ProductVariant,
  async handle(request: RequestInstance) {
    const identifier = commerceIdentifier(request, 'Product variant')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

    await request.validate()
    const error = variantInputError(request)
    if (error)
      return error
    const data = toSnakeCaseKeys(request.only([
      'product_id',
      'productId',
      'variant',
      'type',
      'description',
      'options',
      'status',
      'sku',
      'price',
      'compare_at_price',
      'compareAtPrice',
      'inventory_count',
      'inventoryCount',
    ]))
    const result = await products.variants.update(id, data)
    if (!result)
      return commerceNotFound('Product variant', id)

    return response.json(result)
  },
})
