import { Action } from '@stacksjs/actions/runtime'
import { tags } from '@stacksjs/cms'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'

export default new Action({
  name: 'Tag Store',
  description: 'Tag Store ORM Action',
  method: 'POST',
  async handle(request: RequestInstance) {
    const validated = await request.validate({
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
    })

    const data = {
      name: validated.name,
      description: validated.description,
      taggable_type: request.get<string>('taggable_type'),
    }

    const model = await tags.store(data)

    return response.json(model)
  },
})
