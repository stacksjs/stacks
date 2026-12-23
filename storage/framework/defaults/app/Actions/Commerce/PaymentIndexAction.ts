import { Action } from '@stacksjs/actions/runtime'
import { payments } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { resolveIndexPagination } from './commerce-action'

export default new Action({
  name: 'Payment Index',
  description: 'Payment Index ORM Action',
  method: 'GET',

  async handle(request: RequestInstance) {
    const { perPage, offset } = resolveIndexPagination(request)
    const results = await payments.fetchAll(perPage, offset)

    return response.json(results)
  },
})
