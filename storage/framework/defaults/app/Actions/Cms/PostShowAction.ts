import { Action } from '@stacksjs/actions/runtime'
import { posts } from '@stacksjs/cms'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'Post Show',
  description: 'Post Show ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const id = Number(request.getParam('id'))
    if (!Number.isSafeInteger(id) || id <= 0)
      return response.json({ error: 'Invalid post ID' }, 400)

    const model = await posts.fetchById(id)
    if (!model)
      return response.json({ error: 'Post not found' }, 404)

    return response.json(model)
  },
})
