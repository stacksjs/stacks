import { Action } from '@stacksjs/actions/runtime'
import { categorizable } from '@stacksjs/cms'
import { db } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'
import { positiveIdOrNull } from '@stacksjs/validation/input'

export default new Action({
  name: 'Category Destroy',
  description: 'Category Destroy ORM Action',
  method: 'DELETE',
  async handle(request: RequestInstance) {
    const id = positiveIdOrNull(request.getParam('id'))
    if (!id)
      return response.json({ error: 'Invalid category ID' }, 400)

    // fetchById filters out inactive categories, which can still be removed.
    const category = await db.selectFrom('categorizables').select(['id']).where('id', '=', id).executeTakeFirst()
    if (!category)
      return response.json({ error: 'Category not found' }, 404)

    await categorizable.destroy(id)

    return response.json({ message: 'Category deleted successfully' })
  },
})
