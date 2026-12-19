import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { shippings } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { InputValidationError, parseTextInput } from '@stacksjs/validation/input'
import { commerceIdentifier } from '../commerce-action'
import { assertStopBelongsToCourier, courierFromSession } from './courier-session'
import { stopTransitionError } from './delivery-transition'

/**
 * The stop could not be completed.
 *
 * A reason is required rather than optional: this is the record a customer
 * service agent reads back when the customer asks why nobody came, and "failed"
 * on its own does not answer that.
 */
export default new Action({
  name: 'Delivery Stop Fail',
  description: 'Mark a stop as failed for the authenticated courier.',
  method: 'POST',

  async handle(request: RequestInstance) {
    const session = await courierFromSession(request)
    if (session.error)
      return session.error

    const identifier = commerceIdentifier(request, 'DeliveryStop')
    if (identifier.error)
      return identifier.error
    const { id } = identifier

    let reason
    try {
      reason = parseTextInput(request.get('reason'), 'reason', true, 1000)
    }
    catch (error) {
      if (error instanceof InputValidationError)
        return response.json({ message: error.message }, 422)
      throw error
    }

    const denied = await assertStopBelongsToCourier(id, session.courierId)
    if (denied)
      return denied

    const conflict = await stopTransitionError(id, 'fail')
    if (conflict)
      return conflict

    const stop = await shippings.tracking.failStop(id, reason)
    if (!stop)
      return response.json({ message: 'This delivery stop can no longer be updated.' }, 409)

    return response.json(stop)
  },
})
