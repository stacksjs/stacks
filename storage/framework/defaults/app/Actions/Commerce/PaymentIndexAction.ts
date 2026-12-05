import { Action } from '@stacksjs/actions/runtime'
import { payments } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { sliceCommercePage } from './commerce-action'

export default new Action({
  name: 'Payment Index',
  description: 'Payment Index ORM Action',
  method: 'GET',

  async handle(request: RequestInstance) {
    const results = await payments.fetchAll()

    return response.json(sliceCommercePage(request, results))
  },
})
