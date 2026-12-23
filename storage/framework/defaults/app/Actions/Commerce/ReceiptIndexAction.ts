import { Action } from '@stacksjs/actions/runtime'
import { receipts } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { resolveIndexPagination } from './commerce-action'

export default new Action({
  name: 'Receipt Index',
  description: 'Receipt Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const { perPage, offset } = resolveIndexPagination(request)
    const results = await receipts.fetchAll(perPage, offset)

    return response.json(results)
  },
})
