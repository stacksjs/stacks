import { Action } from '@stacksjs/actions/runtime'
import { hasAnyRole } from '@stacksjs/auth'
import { comments } from '@stacksjs/cms'
import { response } from '@stacksjs/router'

const MODERATOR_ROLES = ['admin', 'superadmin', 'super-admin', 'owner', 'moderator', 'editor']

export default new Action({
  name: 'Comment Destroy',
  description: 'Comment Destroy ORM Action',
  method: 'DELETE',
  async handle(request: RequestInstance) {
    const user = await request.user()
    if (!user?.id)
      return response.json({ error: 'Authentication required' }, 401)

    const id = Number(request.getParam('id'))
    if (!Number.isSafeInteger(id) || id <= 0)
      return response.json({ error: 'Invalid comment ID' }, 400)

    const existing = await comments.fetchCommentById(id)
    if (!existing)
      return response.json({ error: 'Comment not found' }, 404)

    const ownerId = (existing as unknown as Record<string, unknown>).user_id
    const isOwner = ownerId !== undefined && ownerId !== null && Number(ownerId) === Number(user.id)
    if (!isOwner && !(await hasAnyRole(user, MODERATOR_ROLES)))
      return response.json({ error: 'Forbidden' }, 403)

    await comments.destroy(id)

    return response.json({ message: 'Model deleted!' })
  },
})
