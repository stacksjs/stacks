import { Action } from '@stacksjs/actions/runtime'

import { giftCards } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'

import { response } from '@stacksjs/router'
import { commerceIdentifier, commerceMinorAmountAliasError, commerceNotFound } from './commerce-action'
import { giftCardInputError } from './GiftCardInput'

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

    const inputError = giftCardInputError(request)
    if (inputError)
      return inputError

    const initialErr = commerceMinorAmountAliasError(request, ['initial_balance', 'initialBalance'], 'Initial balance', { min: 1 })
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

    const existing = await giftCards.fetchById(id)
    if (!existing)
      return commerceNotFound('Gift card', id)

    // Only a balance being changed is held to this. A card reloaded past what
    // it was issued with is in order, and its other details can still be edited.
    const stored = existing as unknown as Record<string, unknown>
    const changesBalance = ['initial_balance', 'current_balance'].some((field) => {
      const value = data[field]
      return value !== undefined && value !== null && value !== '' && Number(value) !== Number(stored[field])
    })
    const mergedInitial = data.initial_balance !== undefined && data.initial_balance !== null && data.initial_balance !== ''
      ? Number(data.initial_balance)
      : Number(stored.initial_balance)
    const mergedCurrent = data.current_balance !== undefined && data.current_balance !== null && data.current_balance !== ''
      ? Number(data.current_balance)
      : Number(stored.current_balance)

    if (
      changesBalance
      && Number.isFinite(mergedInitial)
      && Number.isFinite(mergedCurrent)
      && mergedCurrent > mergedInitial
    ) {
      return response.json({
        message: 'Current balance cannot exceed initial balance.',
        errors: { current_balance: ['Current balance cannot exceed initial balance.'] },
      }, 422)
    }

    const model = await giftCards.update(id, data)
    if (!model)
      return commerceNotFound('Gift card', id)

    return response.json(model)
  },
})
