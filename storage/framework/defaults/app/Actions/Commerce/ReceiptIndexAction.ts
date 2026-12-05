import { Action } from '@stacksjs/actions/runtime'
import { receipts } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { sliceCommercePage } from './commerce-action'

export default new Action({
  name: 'Receipt Index',
  description: 'Receipt Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const results = await receipts.fetchAll()

    return response.json(sliceCommercePage(request, results))
  },
})
