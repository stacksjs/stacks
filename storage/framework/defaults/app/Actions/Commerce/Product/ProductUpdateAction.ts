import { Action } from '@stacksjs/actions/runtime'
import { products } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceIdentifier, commerceMinorAmountError, commerceNotFound } from '../commerce-action'
import { inventoryError } from './product-input'

export default new Action({
  name: 'Product Update',
  description: 'Product Update ORM Action',
  method: 'PATCH',
  model: Product,
  async handle(request: RequestInstance) {
    const identifier = commerceIdentifier(request, 'Product')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

    await request.validate()
    const priceError = commerceMinorAmountError(request, 'price', 'Price', { required: request.get('price') !== undefined, min: 1 })
      ?? inventoryError(request)
    if (priceError)
      return priceError
    const data = toSnakeCaseKeys(request.only([
      'category_id',
      'categoryId',
      'manufacturer_id',
      'manufacturerId',
      'name',
      'slug',
      'description',
      'price',
      'image_url',
      'imageUrl',
      'is_available',
      'isAvailable',
      'inventory_count',
      'inventoryCount',
      'preparation_time',
      'preparationTime',
      'allergens',
      'nutritional_info',
      'nutritionalInfo',
    ]))

    const model = await products.items.update(id, data)
    if (!model)
      return commerceNotFound('Product', id)

    return response.json(model)
  },
})
