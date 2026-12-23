import { Action } from '@stacksjs/actions/runtime'
import { waitlists } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { resolveIndexPagination } from './commerce-action'

export default new Action({
  name: 'WaitlistRestaurant Index',
  description: 'WaitlistRestaurant Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const { perPage, offset } = resolveIndexPagination(request)
    const results = await waitlists.restaurant.fetchAll(perPage, offset)

    return response.json(results)
  },
})
