import { Action } from '@stacksjs/actions/runtime'
import { posts } from '@stacksjs/cms'
import { response } from '@stacksjs/router'
import { sliceCommercePage } from '../Commerce/commerce-action'

export default new Action({
  name: 'Post Index',
  description: 'Post Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const results = await posts.fetchAll()

    return response.json(sliceCommercePage(request, results))
  },
})
