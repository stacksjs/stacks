import { Action } from '@stacksjs/actions/runtime'
import { waitlists } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { prepareWaitlistInput } from './WaitlistInput'

export default new Action({
  name: 'WaitlistProduct Store',
  description: 'Creates a product waitlist entry through the native commerce module.',
  method: 'POST',
  model: WaitlistProduct,
  async handle(request: RequestInstance) {
    await request.validate()

    const data = toSnakeCaseKeys(request.only([
      'product_id',
      'productId',
      'customer_id',
      'customerId',
      'name',
      'email',
      'phone',
      'quantity',
      'notification_preference',
      'notificationPreference',
      'source',
      'notes',
      'status',
      'notified_at',
      'notifiedAt',
      'purchased_at',
      'purchasedAt',
      'cancelled_at',
      'cancelledAt',
    ]))
    const inputError = prepareWaitlistInput(request, data, 'product')
    if (inputError)
      return inputError

    const model = await waitlists.products.store(data)

    return response.json(model)
  },
})
