import { Action } from '@stacksjs/actions/runtime'
import { products } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { variantInputError } from './product-input'

export default new Action({
  name: 'ProductVariant Store',
  description: 'Creates a product variant through the native commerce module.',
  method: 'POST',
  model: ProductVariant,
  async handle(request: RequestInstance) {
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
    const model = await products.variants.store(data)

    return response.json(model)
  },
})
