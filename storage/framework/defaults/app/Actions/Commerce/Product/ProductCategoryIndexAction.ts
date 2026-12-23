import { Action } from '@stacksjs/actions/runtime'

import { products } from '@stacksjs/commerce'

import { response } from '@stacksjs/router'
import { resolveIndexPagination } from '../commerce-action'

export default new Action({
  name: 'Product Category Index',
  description: 'Product Category Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const { perPage, offset } = resolveIndexPagination(request)
    const results = await products.categories.fetchAll(perPage, offset)

    return response.json(results)
  },
})
