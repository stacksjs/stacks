import { Action } from '@stacksjs/actions/runtime'
import { tags } from '@stacksjs/cms'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'Tag Show',
  description: 'Tag Show ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const id = Number(request.getParam('id'))
    if (!Number.isSafeInteger(id) || id <= 0)
      return response.json({ error: 'Invalid tag ID' }, 400)

    const model = await tags.fetchTagById(id)
    if (!model)
      return response.json({ error: 'Tag not found' }, 404)

    return response.json(model)
  },
})
