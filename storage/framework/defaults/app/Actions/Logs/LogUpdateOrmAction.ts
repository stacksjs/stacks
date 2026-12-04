import { Action } from '@stacksjs/actions/runtime'
import { Log } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'

export default new Action({
  name: 'Log Update',
  description: 'Log Update ORM Action',
  method: 'PATCH',
  validations: {
    timestamp: { rule: schema.number() },
    type: { rule: schema.enum(['warning', 'error', 'info', 'success']) },
    source: { rule: schema.enum(['file', 'cli', 'system']) },
    message: { rule: schema.string().min(1).max(10_000) },
    project: { rule: schema.string().max(255) },
    stacktrace: { rule: schema.string().max(50_000) },
    file: { rule: schema.string().max(1000) },
  },
  async handle(request: RequestInstance) {
    const id = Number(request.getParam('id'))
    if (!Number.isSafeInteger(id) || id <= 0)
      return response.json({ error: 'Invalid log ID' }, 400)

    const model = await Log.findOrFail(id)
    const data = request.only(['timestamp', 'type', 'source', 'message', 'project', 'stacktrace', 'file'])
    const result = await model?.update(data as any)

    return response.json(result)
  },
})
