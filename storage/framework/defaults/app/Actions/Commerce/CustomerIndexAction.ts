import { Action } from '@stacksjs/actions/runtime'
import { customers } from '@stacksjs/commerce'

import { response } from '@stacksjs/router'
import { resolveIndexPagination } from './commerce-action'

export default new Action({
  name: 'Customer Index',
  description: 'Customer Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const { perPage, offset } = resolveIndexPagination(request)
    const results = await customers.fetchAll(perPage, offset)

    return response.json(results)
  },
})
