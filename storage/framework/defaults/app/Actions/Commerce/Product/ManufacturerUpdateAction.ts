import { Action } from '@stacksjs/actions/runtime'

import { products } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceIdentifier, commerceNotFound } from '../commerce-action'
import { normalizeFlag } from './product-input'

export default new Action({
  name: 'Manufacturer Update',
  description: 'Updates a manufacturer through the native commerce module.',
  method: 'PATCH',
  model: Manufacturer,
  async handle(request: RequestInstance) {
    const identifier = commerceIdentifier(request, 'Manufacturer')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

    await request.validate()
    const data = toSnakeCaseKeys(request.only([
      'manufacturer',
      'description',
      'country',
      'featured',
    ]))
    const flagError = normalizeFlag(data, 'featured')
    if (flagError)
      return flagError

    const model = await products.manufacturers.update(id, data)
    if (!model)
      return commerceNotFound('Manufacturer', id)

    return response.json(model)
  },
})
