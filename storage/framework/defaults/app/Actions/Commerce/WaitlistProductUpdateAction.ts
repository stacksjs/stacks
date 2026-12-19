import { Action } from '@stacksjs/actions/runtime'
import { waitlists } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceIdentifier, commerceNotFound } from './commerce-action'
import { prepareWaitlistInput } from './WaitlistInput'

export default new Action({
  name: 'WaitlistProduct Update',
  description: 'Updates a product waitlist entry through the native commerce module.',
  method: 'PATCH',
  model: WaitlistProduct,
  async handle(request: RequestInstance) {
    const identifier = commerceIdentifier(request, 'Product waitlist entry')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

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

    const model = await waitlists.products.update(id, data)
    if (!model)
      return commerceNotFound('Product waitlist entry', id)

    return response.json(model)
  },
})
