import { Action } from '@stacksjs/actions/runtime'
import { categorizable } from '@stacksjs/cms'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'

export default new Action({
  name: 'Category Store',
  description: 'Category Store ORM Action',
  method: 'POST',
  model: 'Categorizable',
  async handle(request) {
    const data = await request.validate({
      name: {
        rule: schema.string().required(),
        message: {
          name: 'Name is required',
        },
      },
      description: {
        rule: schema.string().required(),
        message: {
          description: 'Description is required',
        },
      },

      categorizable_type: {
        rule: schema.string().required(),
        message: {
          categorizable_type: 'Categorizable type is required',
        },
      },
    })

    const model = await categorizable.store(data)

    return response.json(model)
  },
})
