import { Action } from '@stacksjs/actions/runtime'
import { receipts } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceReceiptError, commerceIdentifier, commerceNotFound } from './commerce-action'

export default new Action({
  name: 'Receipt Update',
  description: 'Updates a receipt print log through the native commerce module.',
  method: 'PATCH',
  model: Receipt,
  async handle(request: RequestInstance) {
    const identifier = commerceIdentifier(request, 'Receipt')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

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
    const result = await receipts.update(id, data)
    if (!result)
      return commerceNotFound('Receipt', id)

    return response.json(result)
  },
})
