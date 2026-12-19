import { Action } from '@stacksjs/actions/runtime'

import { products } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceAliasError, commerceIdentifier, commerceNotFound } from '../commerce-action'
import { normalizeFlag } from './product-input'

export default new Action({
  name: 'ProductUnit Update',
  description: 'Updates a product unit through the native commerce module.',
  method: 'PATCH',
  model: ProductUnit,
  async handle(request: RequestInstance) {
    const identifier = commerceIdentifier(request, 'Product unit')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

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

    const model = await products.units.update(id, data)
    if (!model)
      return commerceNotFound('Product unit', id)

    return response.json(model)
  },
})
