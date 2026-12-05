import { Action } from '@stacksjs/actions/runtime'

import { giftCards } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'

import { response } from '@stacksjs/router'

export default new Action({
  name: 'GiftCard Store',
  description: 'GiftCard Store ORM Action',
  method: 'POST',
  model: GiftCard,
  async handle(request: RequestInstance) {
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

    const model = await giftCards.store(data)

    return response.json(model)
  },
})
