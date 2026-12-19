import { Action } from '@stacksjs/actions/runtime'
import { tax } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceAliasError } from './commerce-action'

export default new Action({
  name: 'TaxRate Store',
  description: 'Creates a tax rate through the native commerce module.',
  method: 'POST',
  model: TaxRate,
  async handle(request: RequestInstance) {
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
    const model = await tax.store(data)

    return response.json(model)
  },
})
