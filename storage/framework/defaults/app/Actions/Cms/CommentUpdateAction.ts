import { Action } from '@stacksjs/actions/runtime'
import { hasAnyRole } from '@stacksjs/auth'
import { comments, VALID_COMMENT_STATUSES } from '@stacksjs/cms'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'

// 'trash' is what the dashboard calls hiding a comment. It is stored as
// 'rejected', the one status that means that.
const ALLOWED_STATUSES = new Set<string>([...VALID_COMMENT_STATUSES, 'trash'])

export default new Action({
  name: 'Comment Update',
  description: 'Comment Update ORM Action',
  method: 'PATCH',
  model: 'Comment',
  async handle(request) {
    const user = await request.user()
    if (!user?.id)
      return response.json({ error: 'Authentication required' }, 401)

    await request.validate({
      title: {
        rule: schema.string(),
        message: {
          title: 'Title must be a string.',
        },
      },
      body: {
        rule: schema.string(),
        message: {
          body: 'Body must be a string.',
        },
      },
    })
    const id = Number(request.getParam('id'))
    if (!Number.isSafeInteger(id) || id <= 0)
      return response.json({ error: 'Invalid comment ID' }, 400)

    const existing = await comments.fetchCommentById(id)
    if (!existing)
      return response.json({ error: 'Comment not found' }, 404)

    const isModerator = await hasAnyRole(user, ['admin', 'superadmin', 'super-admin', 'owner', 'moderator', 'editor'])
    const ownerId = (existing as unknown as Record<string, unknown>).user_id
    if (!isModerator && Number(ownerId) !== Number(user.id))
      return response.json({ error: 'Forbidden' }, 403)

    // Only include fields explicitly present in the PATCH payload so omitted
    // columns are never overwritten with undefined. Restrict `status` changes
    // to moderators so authors cannot self-approve pending comments.
    const data: Record<string, unknown> = {}
    const title = request.get('title')
    if (title !== undefined) data.title = title
    const body = request.get('body')
    if (body !== undefined) data.body = body
    const status = request.get('status')

    if (status !== undefined) {
      if (!isModerator)
        return response.json({ error: 'Only moderators can change comment status.' }, 403)
      if (typeof status !== 'string' || !ALLOWED_STATUSES.has(status))
        return response.json({ error: 'Invalid comment status.' }, 422)

      data.status = status === 'trash' ? 'rejected' : status
    }

    const model = await comments.update(id, data as Parameters<typeof comments.update>[1])

    return response.json(model)
  },
})
