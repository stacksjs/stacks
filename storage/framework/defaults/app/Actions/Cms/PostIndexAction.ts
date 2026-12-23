import { Action } from '@stacksjs/actions/runtime'
import { posts } from '@stacksjs/cms'
import { response } from '@stacksjs/router'
import { resolveIndexPagination } from '../Commerce/commerce-action'

export default new Action({
  name: 'Post Index',
  description: 'Post Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const { perPage, offset } = resolveIndexPagination(request)
    const results = await posts.fetchAll(perPage, offset)

    return response.json(results)
  },
})
