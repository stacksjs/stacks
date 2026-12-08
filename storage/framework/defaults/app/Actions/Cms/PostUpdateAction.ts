import { Action } from '@stacksjs/actions/runtime'
import { hasAnyRole } from '@stacksjs/auth'
import { posts } from '@stacksjs/cms'
import { formatDate } from '@stacksjs/orm'
import { response } from '@stacksjs/router'

const EDITOR_ROLES = ['admin', 'superadmin', 'super-admin', 'owner', 'moderator', 'editor']

// Category + tag sync was removed because it referenced helpers
// (`categories.findOrCreateByName`, `findOrCreateMany`) that don't
// exist in @stacksjs/cms today. Restore once those functions are
// added.
export default new Action({
  name: 'Post Update',
  description: 'Post Update ORM Action',
  method: 'PATCH',
  async handle(request) {
    const user = await request.user()
    if (!user?.id)
      return response.json({ error: 'Authentication required' }, 401)

    await request.validate()

    const id = Number(request.getParam('id'))
    if (!Number.isSafeInteger(id) || id <= 0)
      return response.json({ error: 'Invalid post ID' }, 400)

    const existing = await posts.fetchById(id)
    if (!existing)
      return response.json({ error: 'Post not found' }, 404)

    const rec = existing as unknown as Record<string, unknown>
    const ownerId = rec.user_id ?? rec.author_id
    const isOwner = ownerId !== undefined && ownerId !== null && Number(ownerId) === Number(user.id)
    if (!isOwner && !(await hasAnyRole(user, EDITOR_ROLES)))
      return response.json({ error: 'Forbidden' }, 403)

    // Only the fields the request sent: an absent one copied through
    // request.get() reached the query as undefined, which binds NULL and
    // erased the stored value (stacksjs/stacks#3010).
    const data = {
      ...request.only(['title', 'excerpt', 'content', 'status', 'poster']),
      updated_at: formatDate(new Date()),
    }

    const model = await posts.update(id, data)

    return response.json(model)
  },
})
