import { Action } from '@stacksjs/actions/runtime'
import { comments } from '@stacksjs/cms'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'Comment Show',
  description: 'Comment Show ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const id = Number(request.getParam('id'))
    if (!Number.isSafeInteger(id) || id <= 0)
      return response.json({ error: 'Invalid comment ID' }, 400)

    const model = await comments.fetchCommentById(id)
    if (!model)
      return response.json({ error: 'Comment not found' }, 404)

    return response.json(model)
  },
})
