import { Action } from '@stacksjs/actions/runtime'

import { products } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceAliasError } from '../commerce-action'
import { normalizeFlag } from './product-input'

export default new Action({
  name: 'ProductUnit Store',
  description: 'Creates a product unit through the native commerce module.',
  method: 'POST',
  model: ProductUnit,
  async handle(request: RequestInstance) {
    await request.validate()

    const data = toSnakeCaseKeys(request.only([
      'product_id',
      'productId',
      'name',
      'abbreviation',
      'type',
      'description',
      'is_default',
      'isDefault',
    ]))
    const error = commerceAliasError(request, ['is_default'], ['product_id'])
      ?? normalizeFlag(data, 'is_default')
    if (error)
      return error

    const model = await products.units.store(data)

    return response.json(model)
  },
})
