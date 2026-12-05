import { Action } from '@stacksjs/actions/runtime'
import { waitlists } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { sliceCommercePage } from './commerce-action'

export default new Action({
  name: 'WaitlistProduct Index',
  description: 'WaitlistProduct Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const results = await waitlists.products.fetchAll()

    return response.json(sliceCommercePage(request, results))
  },
})
