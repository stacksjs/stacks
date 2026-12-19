import { Action } from '@stacksjs/actions/runtime'
import { tax } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceAliasError, commerceIdentifier, commerceNotFound } from './commerce-action'

export default new Action({
  name: 'TaxRate Update',
  description: 'Updates a tax rate through the native commerce module.',
  method: 'PATCH',
  model: TaxRate,
  async handle(request: RequestInstance) {
    const identifier = commerceIdentifier(request, 'Tax rate')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

    await request.validate()
    const conflict = commerceAliasError(request, ['is_default'])
    if (conflict)
      return conflict
    const data = toSnakeCaseKeys(request.only([
      'name',
      'rate',
      'type',
      'country',
      'region',
      'status',
      'is_default',
      'isDefault',
      'code',
      'exemptible',
    ]))
    const model = await tax.update(id, data)
    if (!model)
      return commerceNotFound('Tax rate', id)

    return response.json(model)
  },
})
