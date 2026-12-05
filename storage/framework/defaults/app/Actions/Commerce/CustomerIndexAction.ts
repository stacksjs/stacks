import { Action } from '@stacksjs/actions/runtime'
import { customers } from '@stacksjs/commerce'

import { response } from '@stacksjs/router'
import { sliceCommercePage } from './commerce-action'

export default new Action({
  name: 'Customer Index',
  description: 'Customer Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const results = await customers.fetchAll()

    return response.json(sliceCommercePage(request, results))
  },
})
