import { Action } from '@stacksjs/actions/runtime'
import { isBillable } from '@stacksjs/orm'
import { BILLING_NOT_ENABLED } from '@stacksjs/payments'
import { response } from '@stacksjs/router'
import { parseTextInput, positiveIdOrNull } from '@stacksjs/validation/input'
import { paymentFailure } from './payment-response'

export default new Action({
  name: 'StoreTransactionAction',
  description: 'Store transactions',
  method: 'POST',
  async handle(request: RequestInstance) {
    const productId = positiveIdOrNull(request.get('productId'))
    if (productId === null)
      return response.error('A valid `productId` is required.', 422)

    const user = await request.user()

    if (!user)
      return response.unauthorized('Authentication required')

    if (!isBillable(user))
      return response.error(BILLING_NOT_ENABLED, 503)

    // A transaction records a payment that already happened, so it needs a
    // verifiable Stripe PaymentIntent (`pi_`) or Charge (`ch_`) ID and card brand.
    try {
      const providerId = parseTextInput(request.get('providerId'), 'providerId', true)
      const brand = parseTextInput(request.get('brand'), 'brand', true)
      if (!/^(?:pi|ch)_[a-zA-Z0-9_]+$/.test(providerId))
        return response.error('`providerId` must be a valid Stripe PaymentIntent (`pi_`) or Charge (`ch_`) identifier.', 422)

      const transaction = await user.storeTransaction(productId, {
        provider_id: providerId,
        brand,
        description: parseTextInput(request.get('description'), 'description') ?? undefined,
      })

      if (!transaction)
        return response.error('Could not confirm the transaction record.', 500)
      return response.json(transaction)
    }
    catch (error) {
      return paymentFailure(error)
    }
  },
})
