import { Action } from '@stacksjs/actions/runtime'

import { products } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceIdentifier, commerceNotFound } from '../commerce-action'
import { categoryInputError, normalizeFlag } from './product-input'

export default new Action({
  name: 'Product Category Update',
  description: 'Updates a product category through the native commerce module.',
  method: 'PATCH',
  model: Category,
  async handle(request: RequestInstance) {
    const identifier = commerceIdentifier(request, 'Product category')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

    await request.validate()
    const error = categoryInputError(request)
    if (error)
      return error

    const data = toSnakeCaseKeys(request.only([
      'name',
      'description',
      'slug',
      'image_url',
      'imageUrl',
      'is_active',
      'isActive',
      'parent_category_id',
      'parentCategoryId',
      'display_order',
      'displayOrder',
    ]))
    const flagError = normalizeFlag(data, 'is_active')
    if (flagError)
      return flagError

    const model = await products.categories.update(id, data)
    if (!model)
      return commerceNotFound('Product category', id)

    return response.json(model)
  },
})
