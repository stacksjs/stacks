import { Action } from '@stacksjs/actions/runtime'
import { waitlists } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { commerceIdentifier, commerceNotFound } from './commerce-action'
import { prepareWaitlistInput } from './WaitlistInput'

export default new Action({
  name: 'WaitlistRestaurant Update',
  description: 'Updates a restaurant waitlist entry through the native commerce module.',
  method: 'PATCH',
  model: WaitlistRestaurant,
  async handle(request: RequestInstance) {
    const identifier = commerceIdentifier(request, 'Restaurant waitlist entry')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

    await request.validate()
    const data = toSnakeCaseKeys(request.only([
      'customer_id',
      'customerId',
      'name',
      'email',
      'phone',
      'party_size',
      'partySize',
      'check_in_time',
      'checkInTime',
      'table_preference',
      'tablePreference',
      'status',
      'quoted_wait_time',
      'quotedWaitTime',
      'actual_wait_time',
      'actualWaitTime',
      'queue_position',
      'queuePosition',
      'seated_at',
      'seatedAt',
      'no_show_at',
      'noShowAt',
      'cancelled_at',
      'cancelledAt',
    ]))
    const inputError = prepareWaitlistInput(request, data, 'restaurant')
    if (inputError)
      return inputError

    const model = await waitlists.restaurant.update(id, data)
    if (!model)
      return commerceNotFound('Restaurant waitlist entry', id)

    return response.json(model)
  },
})
