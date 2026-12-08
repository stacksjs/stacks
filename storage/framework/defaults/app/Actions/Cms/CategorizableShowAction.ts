import { Action } from '@stacksjs/actions/runtime'
import { categorizable } from '@stacksjs/cms'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'Category Show',
  description: 'Category Show ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const id = Number(request.getParam('id'))
    if (!Number.isSafeInteger(id) || id <= 0)
      return response.json({ error: 'Invalid category ID' }, 400)

    const model = await categorizable.fetchById(id)
    if (!model)
      return response.json({ error: 'Category not found' }, 404)

    return response.json(model)
  },
})
