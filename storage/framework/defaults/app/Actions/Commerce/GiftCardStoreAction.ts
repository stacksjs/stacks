import { Action } from '@stacksjs/actions/runtime'

import { giftCards } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'

import { response } from '@stacksjs/router'
import { commerceMinorAmountAliasError } from './commerce-action'
import { giftCardInputError } from './GiftCardInput'

export default new Action({
  name: 'GiftCard Store',
  description: 'GiftCard Store ORM Action',
  method: 'POST',
  model: GiftCard,
  async handle(request: RequestInstance) {
    await request.validate()

    const inputError = giftCardInputError(request)
    if (inputError)
      return inputError

    const initialErr = commerceMinorAmountAliasError(request, ['initial_balance', 'initialBalance'], 'Initial balance', { min: 1, required: true })
    if (initialErr)
      return initialErr
    const currentErr = commerceMinorAmountAliasError(request, ['current_balance', 'currentBalance'], 'Current balance', { min: 0 })
    if (currentErr)
      return currentErr

    const data = toSnakeCaseKeys(request.only([
      'customer_id',
      'customerId',
      'code',
      'initial_balance',
      'initialBalance',
      'current_balance',
      'currentBalance',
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
      'last_used_date',
      'lastUsedDate',
      'template_id',
      'templateId',
    ]))

    const initialBalance = data.initial_balance !== undefined && data.initial_balance !== null && data.initial_balance !== ''
      ? Number(data.initial_balance)
      : Number.NaN
    const currentBalance = data.current_balance !== undefined && data.current_balance !== null && data.current_balance !== ''
      ? Number(data.current_balance)
      : Number.NaN

    if (
      Number.isFinite(initialBalance)
      && Number.isFinite(currentBalance)
      && currentBalance > initialBalance
    ) {
      return response.json({
        message: 'Current balance cannot exceed initial balance.',
        errors: { current_balance: ['Current balance cannot exceed initial balance.'] },
      }, 422)
    }

    const model = await giftCards.store(data)

    return response.json(model)
  },
})
