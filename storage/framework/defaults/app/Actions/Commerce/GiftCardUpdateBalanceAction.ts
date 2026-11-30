import { Action } from '@stacksjs/actions/runtime'
import { giftCards } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { commerceIdentifier } from './commerce-action'

export default new Action({
  name: 'Update Gift Card Balance',
  description: 'Update the balance of a gift card',
  method: 'PATCH',

  async handle(request) {
    const idResult = commerceIdentifier(request, 'Gift card')
    const id = 'error' in idResult ? Number(request.get('id')) : Number(idResult.id)
    const rawAmount = request.get('amount')
    const amount = Number(rawAmount)

    if (!Number.isInteger(id) || id <= 0) {
      return response.json({
        error: 'A valid gift card id is required',
      }, 422)
    }

    if (rawAmount === undefined || rawAmount === null || rawAmount === '' || !Number.isFinite(amount)) {
      return response.json({
        error: 'A finite numeric amount is required',
      }, 422)
    }

    try {
      const updatedGiftCard = await giftCards.updateBalance(id, amount)

      return response.json({
        gift_card: updatedGiftCard,
      })
    }
    catch (error) {
      if (error instanceof Error) {
        return response.json({
          error: error.message,
        }, 400)
      }

      throw error
    }
  },
})
