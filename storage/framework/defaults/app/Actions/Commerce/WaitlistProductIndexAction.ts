import { Action } from '@stacksjs/actions/runtime'
import { waitlists } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { resolveIndexPagination } from './commerce-action'

export default new Action({
  name: 'WaitlistProduct Index',
  description: 'WaitlistProduct Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const { perPage, offset } = resolveIndexPagination(request)
    const results = await waitlists.products.fetchAll(perPage, offset)

    return response.json(results)
  },
})
