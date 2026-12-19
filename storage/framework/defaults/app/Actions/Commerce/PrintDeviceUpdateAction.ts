import { Action } from '@stacksjs/actions/runtime'
import { devices } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceAliasError, commerceIdentifier, commerceNotFound } from './commerce-action'

export default new Action({
  name: 'PrintDevice Update',
  description: 'Updates a print device through the native commerce module.',
  method: 'PATCH',
  model: PrintDevice,
  async handle(request: RequestInstance) {
    const identifier = commerceIdentifier(request, 'Print device')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

    await request.validate()
    const error = commerceAliasError(request, ['mac_address', 'last_ping'])
    if (error)
      return error

    const data = toSnakeCaseKeys(request.only([
      'name',
      'mac_address',
      'macAddress',
      'location',
      'terminal',
      'status',
      'last_ping',
      'lastPing',
    ]))
    const model = await devices.update(id, data)
    if (!model)
      return commerceNotFound('Print device', id)

    return response.json(model)
  },
})
