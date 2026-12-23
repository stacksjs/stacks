import { Action } from '@stacksjs/actions/runtime'
import { devices } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { resolveIndexPagination } from './commerce-action'

export default new Action({
  name: 'PrintDevice Index',
  description: 'PrintDevice Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const { perPage, offset } = resolveIndexPagination(request)
    const results = await devices.fetchAll(perPage, offset)

    return response.json(results)
  },
})
