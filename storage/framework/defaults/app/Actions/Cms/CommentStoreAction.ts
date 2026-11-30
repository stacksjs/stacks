import { Action } from '@stacksjs/actions/runtime'
import { comments } from '@stacksjs/cms'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'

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

    const data = {
      title: request.get('title'),
      body: request.get('body'),
      status: 'pending',
      commentables_id: request.get<number>('commentables_id'),
      commentables_type: request.get<string>('commentables_type'),
      user_id: Number(user.id),
    }

    const model = await comments.store(data)

    return response.json(model)
  },
})
