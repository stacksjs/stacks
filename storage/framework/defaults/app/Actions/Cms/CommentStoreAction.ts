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
    if (rawType && !ALLOWED_COMMENTABLE_TYPES.has(rawType))
      return response.json({ error: 'Unsupported comment target type.' }, 422)
    if (request.get('commentables_id') !== undefined && (!Number.isSafeInteger(rawTargetId) || rawTargetId <= 0))
      return response.json({ error: 'Invalid comment target ID.' }, 422)

    const data = {
      title: request.get('title'),
      body: request.get('body'),
      status: 'pending',
      commentables_id: Number.isSafeInteger(rawTargetId) && rawTargetId > 0 ? rawTargetId : undefined,
      commentables_type: rawType || undefined,
      user_id: Number(user.id),
    }

    const model = await comments.store(data)

    return response.json(model)
  },
})
