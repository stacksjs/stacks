import { Action } from '@stacksjs/actions/runtime'
import { authors, posts } from '@stacksjs/cms'
import { formatDate } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { storedBoolean } from '@stacksjs/validation/input'
import { postInput } from './post-input'

// Category + tag attach was removed because it referenced helpers
// (`categories.findOrCreateByName`, `findOrCreateMany`) that don't
// exist in @stacksjs/cms today. Restore them once those functions
// are added — see the Update action for the same shape.
export default new Action({
  name: 'Post Store',
  description: 'Post Store ORM Action',
  method: 'POST',
  async handle(request) {
    await request.validate()

    const user = await request.user()

    if (!user)
      return response.unauthorized('Authentication required')

    const input = postInput(request, true)
    if ('error' in input)
      return response.json(input, 422)

    // `name` is a column of the default User model, not of every User model,
    // so it is read as what it is: possibly absent. An author with no name
    // falls back to the email, which every authenticated user has.
    const author = await authors.findOrCreate({
      name: typeof user.name === 'string' && user.name !== '' ? user.name : user.email,
      email: user.email,
    })

    const data = {
      author_id: author.id,
      title: request.get('title'),
      excerpt: request.get('excerpt'),
      content: request.get('content'),
      ...input,
      status: input.status ?? 'draft',
      ...(input.status === 'published' ? { published_at: formatDate(new Date()) } : {}),
      poster: request.get('poster'),
      views: 0,
    }

    const model = await posts.store(data as Parameters<typeof posts.store>[0])

    return response.json({ ...model, is_featured: storedBoolean(model.is_featured, false) })
  },
})
