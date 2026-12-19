import { Action } from '@stacksjs/actions/runtime'
import { isBillable } from '@stacksjs/orm'
import { BILLING_NOT_ENABLED } from '@stacksjs/payments'
import { response } from '@stacksjs/router'
import { forBrowser, paymentFailure, paymentMethodReference } from './payment-response'

export default new Action({
  name: 'StorePaymentMethodAction',
  description: 'Store the customers payment methods',
  method: 'POST',
  async handle(request: RequestInstance) {
    const user = await request.user()

    if (!user)
      return response.unauthorized('Authentication required')

    if (!isBillable(user))
      return response.error(BILLING_NOT_ENABLED, 503)

    const paymentMethod = paymentMethodReference(request.get('setupIntent'))
    if (typeof paymentMethod !== 'string')
      return response.error('A payment method ID is required.', 422)

    try {
      return response.json(forBrowser(await user.addPaymentMethod(paymentMethod)))
    }
    catch (error) {
      return paymentFailure(error)
    }
  },
})
