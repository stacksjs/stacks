import { Action } from '@stacksjs/actions/runtime'
import { hasAnyRole } from '@stacksjs/auth'
import { posts } from '@stacksjs/cms'
import { response } from '@stacksjs/router'

const EDITOR_ROLES = ['admin', 'superadmin', 'super-admin', 'owner', 'moderator', 'editor']

export default new Action({
  name: 'Post Destroy',
  description: 'Post Destroy ORM Action',
  method: 'DELETE',
  async handle(request: RequestInstance) {
    const user = await request.user()
    if (!user?.id)
      return response.json({ error: 'Authentication required' }, 401)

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

    await posts.destroy(id)

    return response.json({ message: 'Post deleted!' })
  },
})
