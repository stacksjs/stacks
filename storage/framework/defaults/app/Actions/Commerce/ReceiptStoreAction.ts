import { Action } from '@stacksjs/actions/runtime'
import { receipts } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceReceiptError } from './commerce-action'

export default new Action({
  name: 'Receipt Store',
  description: 'Creates a receipt print log through the native commerce module.',
  method: 'POST',
  model: Receipt,
  async handle(request: RequestInstance) {
    await request.validate()
    const error = commerceReceiptError(request)
    if (error)
      return error

    const data = toSnakeCaseKeys(request.only([
      'print_device_id',
      'printDeviceId',
      'printer',
      'document',
      'timestamp',
      'status',
      'size',
      'pages',
      'duration',
      'metadata',
    ]))
    const model = await receipts.store(data)

    return response.json(model)
  },
})
