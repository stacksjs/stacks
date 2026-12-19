import { randomUUIDv7 } from 'bun'

import { Action } from '@stacksjs/actions/runtime'

import { customers } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceAliasError, commerceMinorAmountAliasError } from './commerce-action'

export default new Action({
  name: 'Customer Store',
  description: 'Customer Store ORM Action',
  method: 'POST',
  model: Customer,
  async handle(request) {
    await request.validate()

    const spentError = commerceMinorAmountAliasError(request, ['total_spent', 'totalSpent'], 'Total spent', { rejectEmpty: true })
      ?? commerceAliasError(request, ['last_order'])
    if (spentError)
      return spentError

    // Only the fields the request sent: an absent one copied through
    // request.get() reached the query as undefined, which binds NULL and
    // erased the stored value or the column default (stacksjs/stacks#3010).
    const lastOrder = request.get('last_order', request.get('lastOrder'))
    const data = toSnakeCaseKeys({
      ...(lastOrder !== undefined ? { last_order: lastOrder } : {}),
      ...request.only(['name', 'email', 'phone', 'total_spent', 'totalSpent', 'status', 'avatar']),
      uuid: randomUUIDv7(),
    })

    const model = await customers.store(data)

    return response.json(model)
  },
})
