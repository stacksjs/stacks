import { Action } from '@stacksjs/actions/runtime'
import { Author } from '@stacksjs/orm'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'Author Show',
  description: 'Fetch a single author by ID',
  method: 'GET',
  async handle(request: RequestInstance) {
    const id = Number(request.getParam('id'))
    if (!Number.isSafeInteger(id) || id <= 0)
      return response.json({ error: 'Invalid author ID' }, 400)

    const result = await Author.find(id)

    if (!result) {
      return response.json({ error: 'Author not found' }, 404)
    }

    return response.json(result)
  },
})
