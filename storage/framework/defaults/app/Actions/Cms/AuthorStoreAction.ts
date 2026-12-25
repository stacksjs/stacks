import { Action } from '@stacksjs/actions/runtime'
import { Author } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'

export default new Action({
  name: 'Author Store',
  description: 'Create a new author',
  method: 'POST',
  validations: {
    name: {
      rule: schema.string().required().min(2).max(255),
      message: 'Name must be between 2 and 255 characters.',
    },
    email: {
      rule: schema.string().required().email().max(254),
      message: 'A valid email is required.',
    },
  },
  async handle(request: RequestInstance) {
    const name = String(request.get('name') ?? '').trim()
    const email = String(request.get('email') ?? '').trim()

    if (name.length < 2 || name.length > 255) {
      return response.json({ error: 'Name must be between 2 and 255 characters.' }, 422)
    }

    if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return response.json({ error: 'A valid email is required.' }, 422)
    }

    const result = await Author.firstOrCreate(
      { email },
      { name, email },
    )

    return response.json(result)
  },
})
