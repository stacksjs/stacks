import { Action } from '@stacksjs/actions/runtime'
import { tags } from '@stacksjs/cms'
import { response } from '@stacksjs/router'
import { positiveIdOrNull } from '@stacksjs/validation/input'

export default new Action({
  name: 'Tag Destroy',
  description: 'Tag Destroy ORM Action',
  method: 'DELETE',
  async handle(request: RequestInstance) {
    const id = positiveIdOrNull(request.getParam('id'))
    if (!id)
      return response.json({ error: 'Invalid tag ID' }, 400)

    if (!(await tags.fetchTagById(id)))
      return response.json({ error: 'Tag not found' }, 404)

    await tags.destroy(id)

    return response.json({ message: 'Tag deleted successfully' })
  },
})
