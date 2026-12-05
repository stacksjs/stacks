import { Action } from '@stacksjs/actions/runtime'
import { devices } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { sliceCommercePage } from './commerce-action'

export default new Action({
  name: 'PrintDevice Index',
  description: 'PrintDevice Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const results = await devices.fetchAll()

    return response.json(sliceCommercePage(request, results))
  },
})
