import { Action } from '@stacksjs/actions/runtime'
import { orders } from '@stacksjs/commerce'

import { response } from '@stacksjs/router'
import { resolveIndexPagination } from './commerce-action'

export default new Action({
  name: 'Order Index',
  description: 'Order Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const { perPage, offset } = resolveIndexPagination(request)
    const results = await orders.fetchAll(perPage, offset)

    return response.json(results)
  },
})
