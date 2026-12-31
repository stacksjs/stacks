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
    if (idResult.error)
      return idResult.error

    const { id } = idResult
    const rawAmount = request.get<unknown>('amount')
    const amount = typeof rawAmount === 'string' && /^[+-]?\d+$/.test(rawAmount.trim()) ? Number(rawAmount) : rawAmount

    if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount === 0) {
      return response.json({
        error: 'A non-zero whole number of minor units is required',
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
        const message = error.message
        if (/not found/i.test(message))
          return response.json({ error: `Gift card ${id} was not found.` }, 404)
        if (/not active|not reloadable|expired|insufficient/i.test(message))
          return response.json({ error: message }, 422)
      }

      console.error('[commerce] GiftCardUpdateBalanceAction failed:', error)
      return response.json({ error: 'Gift card balance could not be updated.' }, 500)
    }
  },
})
