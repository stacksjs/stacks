import { Action } from '@stacksjs/actions/runtime'

import { products } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceMinorAmountError } from '../commerce-action'
import { normalizeFlag, productInputError } from './product-input'

export default new Action({
  name: 'ProductItem Store',
  description: 'ProductItem Store ORM Action',
  method: 'POST',
  model: Product,
  async handle(request: RequestInstance) {
    await request.validate()
    const error = commerceMinorAmountError(request, 'price', 'Price', { required: true, min: 1 })
      ?? productInputError(request)
    if (error)
      return error
    // The dashboard sends camelCase (`imageUrl`); the table is snake_case, as
    // ProductUpdateAction already accounts for. Without this every product
    // added from the dashboard failed with "no column named imageUrl".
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

    const flagError = normalizeFlag(data, 'is_available')
    if (flagError)
      return flagError

    const model = await products.items.store(data)

    return response.json(model)
  },
})
