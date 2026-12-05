import { Action } from '@stacksjs/actions/runtime'

import { products } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { commerceIdentifier, commerceNotFound } from '../commerce-action'

export default new Action({
  name: 'Product Category Show',
  description: 'Fetches a single product category through the native commerce module.',
  method: 'GET',
  async handle(request: RequestInstance) {
    const identifier = commerceIdentifier(request, 'Product category')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

    const model = await products.categories.fetchById(id)
    if (!model)
      return commerceNotFound('Product category', id)

    return response.json(model)
  },
})
