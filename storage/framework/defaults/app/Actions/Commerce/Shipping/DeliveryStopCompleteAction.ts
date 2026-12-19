import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { shippings } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { InputValidationError, parseTextInput } from '@stacksjs/validation/input'
import { commerceIdentifier } from '../commerce-action'
import { assertStopBelongsToCourier, courierFromSession } from './courier-session'
import { stopTransitionError } from './delivery-transition'

/**
 * The handover is done.
 *
 * Completing a dropoff marks the order delivered; completing a pickup means the
 * order is on the vehicle and moves it out for delivery instead.
 */
export default new Action({
  name: 'Delivery Stop Complete',
  description: 'Complete a stop for the authenticated courier.',
  method: 'POST',

  async handle(request: RequestInstance) {
    const session = await courierFromSession(request)
    if (session.error)
      return session.error

    const identifier = commerceIdentifier(request, 'DeliveryStop')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

    const denied = await assertStopBelongsToCourier(id, session.courierId)
    if (denied)
      return denied

    const conflict = await stopTransitionError(id, 'complete')
    if (conflict)
      return conflict

    let notes
    try {
      notes = parseTextInput(request.get('notes'), 'notes', false, 1000)
    }
    catch (error) {
      if (error instanceof InputValidationError)
        return response.json({ message: error.message }, 422)
      throw error
    }

    const stop = await shippings.tracking.completeStop(id, notes ?? undefined)
    if (!stop)
      return response.json({ message: 'This delivery stop can no longer be updated.' }, 409)

    return response.json(stop)
  },
})
