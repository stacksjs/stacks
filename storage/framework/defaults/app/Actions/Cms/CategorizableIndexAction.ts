import { Action } from '@stacksjs/actions/runtime'
import { categorizable } from '@stacksjs/cms'
import { response } from '@stacksjs/router'
import { resolveIndexPagination } from '../Commerce/commerce-action'

export default new Action({
  name: 'Category Index',
  description: 'Category Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const { perPage, offset } = resolveIndexPagination(request)
    const results = await categorizable.fetchAll(perPage, offset)

    return response.json(results)
  },
})
