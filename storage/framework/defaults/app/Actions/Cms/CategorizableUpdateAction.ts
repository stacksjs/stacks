import { Action } from '@stacksjs/actions/runtime'
import { categorizable } from '@stacksjs/cms'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'

export default new Action({
  name: 'Category Update',
  description: 'Category Update ORM Action',
  method: 'PATCH',
  model: 'Categorizable',
  async handle(request) {
    /*
     * PATCH, so these are NOT required: a partial update sends the fields it
     * means to change. The messages used to say "X is required", which fires on
     * a type failure and never on absence - a message describing a rule the
     * block does not have.
     */
    await request.validate({
      name: {
        rule: schema.string(),
        message: {
          name: 'Name must be a string.',
        },
      },
      description: {
        rule: schema.string(),
        message: {
          description: 'Description must be a string.',
        },
      },
    })

    const id = Number(request.getParam('id'))

    // Only the fields the request sent: an absent one copied through
    // request.get() reached the query as undefined, which binds NULL and
    // erased the stored value (stacksjs/stacks#3010).
    const raw = request.only(['name', 'description'])
    const data = {
      ...(raw.name !== undefined ? { name: raw.name } : {}),
      ...(raw.description != null ? { description: raw.description } : {}),
    }

    const model = await categorizable.update({ id, ...data })

    return response.json(model)
  },
})
