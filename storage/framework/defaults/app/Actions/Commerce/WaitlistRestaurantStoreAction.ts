import { Action } from '@stacksjs/actions/runtime'
import { waitlists } from '@stacksjs/commerce'
import { toSnakeCaseKeys } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { prepareWaitlistInput } from './WaitlistInput'

export default new Action({
  name: 'WaitlistRestaurant Store',
  description: 'Creates a restaurant waitlist entry through the native commerce module.',
  method: 'POST',
  model: WaitlistRestaurant,
  async handle(request: RequestInstance) {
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

    const model = await waitlists.restaurant.store(data)

    return response.json(model)
  },
})
