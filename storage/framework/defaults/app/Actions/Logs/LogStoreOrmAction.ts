import { Action } from '@stacksjs/actions/runtime'
import { Log } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'

export default new Action({
  name: 'Log Store',
  description: 'Log Store ORM Action',
  method: 'POST',
  validations: {
    timestamp: { rule: schema.number() },
    type: { rule: schema.enum(['warning', 'error', 'info', 'success']) },
    source: { rule: schema.enum(['file', 'cli', 'system']) },
    message: { rule: schema.string().min(1).max(10_000).required() },
    project: { rule: schema.string().max(255) },
    stacktrace: { rule: schema.string().max(50_000) },
    file: { rule: schema.string().max(1000) },
  },
  async handle(request: RequestInstance) {
    const data = request.only(['timestamp', 'type', 'source', 'message', 'project', 'stacktrace', 'file'])
    const model = await Log.create(data as any)

    return response.json(model, 201)
  },
})
