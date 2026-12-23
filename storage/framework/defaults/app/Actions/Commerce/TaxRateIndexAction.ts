import { Action } from '@stacksjs/actions/runtime'
import { tax } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { resolveIndexPagination } from './commerce-action'

export default new Action({
  name: 'TaxRate Index',
  description: 'TaxRate Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const { perPage, offset } = resolveIndexPagination(request)
    const results = await tax.fetchAll(perPage, offset)

    return response.json(results)
  },
})
