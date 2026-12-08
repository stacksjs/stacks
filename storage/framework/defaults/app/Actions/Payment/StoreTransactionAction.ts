import { Action } from '@stacksjs/actions/runtime'
import { isBillable } from '@stacksjs/orm'
import { BILLING_NOT_ENABLED } from '@stacksjs/payments'
import { response } from '@stacksjs/router'
import { paymentFailure } from './payment-response'

export default new Action({
  name: 'StoreTransactionAction',
  description: 'Store transactions',
  method: 'POST',
  async handle(request: RequestInstance) {
    const productId = Number(request.get('productId'))
    if (!Number.isInteger(productId) || productId <= 0)
      return response.error('A valid `productId` is required.', 422)

    const user = await request.user()

    if (!user)
      return response.unauthorized('Authentication required')

    if (!isBillable(user))
      return response.error(BILLING_NOT_ENABLED, 503)

    // A transaction records a payment that already happened, so it needs a
    // verifiable Stripe PaymentIntent (`pi_`) or Charge (`ch_`) ID and card brand.
    const providerId = String(request.get('providerId') ?? '').trim()
    const brand = String(request.get('brand') ?? '').trim()

    if (!providerId || !brand)
      return response.error('A transaction needs the `providerId` of the Stripe payment and the card `brand`.', 422)

    if (!providerId.startsWith('pi_') && !providerId.startsWith('ch_'))
      return response.error('`providerId` must be a valid Stripe PaymentIntent (`pi_`) or Charge (`ch_`) identifier.', 422)

    try {
      const transaction = await user.storeTransaction(productId, {
        provider_id: providerId,
        brand,
        description: request.get('description') ? String(request.get('description')) : undefined,
      })

      return response.json(transaction)
    }
    catch (error) {
      return paymentFailure(error)
    }
  },
})
