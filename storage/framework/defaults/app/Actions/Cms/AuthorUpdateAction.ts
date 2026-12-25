import { Action } from '@stacksjs/actions/runtime'
import { Author } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'

export default new Action({
  name: 'Author Update',
  description: 'Update an existing author',
  method: 'PATCH',
  validations: {
    name: {
      rule: schema.string().min(2).max(255),
      message: 'Name must be between 2 and 255 characters.',
    },
    email: {
      rule: schema.string().email().max(254),
      message: 'A valid email is required.',
    },
  },
  async handle(request: RequestInstance) {
    const id = Number(request.getParam('id'))
    if (!Number.isInteger(id) || id < 1) {
      return response.json({ error: 'A valid author id is required' }, 422)
    }

    const author = await Author.find(id)

    if (!author) {
      return response.json({ error: 'Author not found' }, 404)
    }

    // Only the fields the request sent: an absent one copied through
    // request.get() reached the query as undefined, which binds NULL and
    // erased the stored value (stacksjs/stacks#3010).
    const raw = request.only(['name', 'email']) as Record<string, unknown>
    const updates: Record<string, string> = {}

    if ('name' in raw) {
      const name = typeof raw.name === 'string' ? raw.name.trim() : ''
      if (name.length < 2 || name.length > 255) {
        return response.json({ error: 'Name must be between 2 and 255 characters.' }, 422)
      }

      updates.name = name
    }

    if ('email' in raw) {
      const email = typeof raw.email === 'string' ? raw.email.trim() : ''
      if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return response.json({ error: 'A valid email is required.' }, 422)
      }

      updates.email = email
    }

    if (Object.keys(updates).length === 0) {
      return response.json(author)
    }

    const result = await author.update(updates)

    return response.json(result)
  },
})
