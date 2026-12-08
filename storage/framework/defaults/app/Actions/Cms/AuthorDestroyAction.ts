import { Action } from '@stacksjs/actions/runtime'
import { hasAnyRole } from '@stacksjs/auth'
import { Author } from '@stacksjs/orm'
import { response } from '@stacksjs/router'

const ADMIN_ROLES = ['admin', 'superadmin', 'super-admin', 'owner', 'editor']

export default new Action({
  name: 'Author Destroy',
  description: 'Delete an author',
  method: 'DELETE',
  async handle(request: RequestInstance) {
    const user = await request.user()
    if (!user?.id)
      return response.json({ error: 'Authentication required' }, 401)

    const id = Number(request.getParam('id'))
    if (!Number.isSafeInteger(id) || id <= 0)
      return response.json({ error: 'Invalid author ID' }, 400)

    const author = await Author.find(id)

    if (!author) {
      return response.json({ error: 'Author not found' }, 404)
    }

    const ownerId = (author as unknown as Record<string, unknown>).user_id
    const isOwner = ownerId !== undefined && ownerId !== null && Number(ownerId) === Number(user.id)
    if (!isOwner && !(await hasAnyRole(user, ADMIN_ROLES)))
      return response.json({ error: 'Forbidden' }, 403)

    await author.delete()

    return response.json({ success: true, message: 'Author deleted' })
  },
})
