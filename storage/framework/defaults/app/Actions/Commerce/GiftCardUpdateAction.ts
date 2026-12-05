import { Action } from '@stacksjs/actions/runtime'

import { giftCards } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'

import { response } from '@stacksjs/router'
import { commerceIdentifier, commerceNotFound } from './commerce-action'

export default new Action({
  name: 'GiftCard Update',
  description: 'GiftCard Update ORM Action',
  method: 'PATCH',
  model: GiftCard,
  async handle(request: RequestInstance) {
    const identifier = commerceIdentifier(request, 'Gift card')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

    await request.validate()
    const data = toSnakeCaseKeys(request.only([
      'customer_id',
      'customerId',
      'code',
      'initial_balance',
      'initialBalance',
      'currency',
      'status',
      'purchaser_id',
      'purchaserId',
      'recipient_email',
      'recipientEmail',
      'recipient_name',
      'recipientName',
      'personal_message',
      'personalMessage',
      'is_digital',
      'isDigital',
      'is_reloadable',
      'isReloadable',
      'is_active',
      'isActive',
      'expiry_date',
      'expiryDate',
      'template_id',
      'templateId',
    ]))

    const model = await giftCards.update(id, data)
    if (!model)
      return commerceNotFound('Gift card', id)

    return response.json(model)
  },
})
