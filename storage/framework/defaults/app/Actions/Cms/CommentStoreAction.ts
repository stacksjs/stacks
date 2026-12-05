import { Action } from '@stacksjs/actions/runtime'
import { comments } from '@stacksjs/cms'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'

const ALLOWED_COMMENTABLE_TYPES = new Set(['posts', 'pages', 'products', 'post', 'page', 'product'])

export default new Action({
  name: 'Comment Store',
  description: 'Comment Store ORM Action',
  method: 'POST',
  async handle(request: RequestInstance) {
    const user = await request.user()
    if (!user?.id)
      return response.json({ error: 'Authentication required' }, 401)

    await request.validate({
      title: {
        rule: schema.string().min(1).max(255).required(),
        message: {
          title: 'Title is required',
        },
      },
      body: {
        rule: schema.string().min(1).max(10_000).required(),
        message: {
          body: 'Body is required',
        },
      },
    })

    const rawType = String(request.get<string>('commentables_type') ?? '').trim().toLowerCase()
    const rawTargetId = Number(request.get<number>('commentables_id'))
    // A comment belongs to something: `comments.store` refuses one without a
    // target, so a missing one is the caller's error (422), not a 500.
    if (!rawType || !ALLOWED_COMMENTABLE_TYPES.has(rawType))
      return response.json({ error: 'Unsupported comment target type.' }, 422)
    if (!Number.isSafeInteger(rawTargetId) || rawTargetId <= 0)
      return response.json({ error: 'Invalid comment target ID.' }, 422)

    const data = {
      title: String(request.get('title')),
      body: String(request.get('body')),
      status: 'pending',
      commentables_id: rawTargetId,
      commentables_type: rawType,
      user_id: Number(user.id),
    }

    const model = await comments.store(data)

    return response.json(model)
  },
})
