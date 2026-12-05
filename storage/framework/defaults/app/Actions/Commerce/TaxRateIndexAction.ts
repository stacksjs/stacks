import { Action } from '@stacksjs/actions/runtime'
import { tax } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { sliceCommercePage } from './commerce-action'

export default new Action({
  name: 'TaxRate Index',
  description: 'TaxRate Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const results = await tax.fetchAll()

    return response.json(sliceCommercePage(request, results))
  },
})
