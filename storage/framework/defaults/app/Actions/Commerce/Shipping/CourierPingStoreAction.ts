import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { shippings } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { isValidIsoTimestamp } from '@stacksjs/validation'
import { InputValidationError, parseNumberInput } from '@stacksjs/validation/input'
import { commerceAliasError } from '../commerce-action'
import { courierFromSession } from './courier-session'

/**
 * A position fix from a courier's device.
 *
 * The one write path into `courier_pings`: `recordCourierPing` also moves the
 * courier's denormalised position, recomputes the stop's ETA, broadcasts to
 * everyone watching the order, and latches the nearby and arrival thresholds so
 * each fires once. Writing the row directly skips all of it.
 */
export default new Action({
  name: 'Courier Ping Store',
  description: 'Record a position fix from the authenticated courier\'s device.',
  method: 'POST',

  async handle(request: RequestInstance) {
    const session = await courierFromSession(request)
    if (session.error)
      return session.error

    let latitude, longitude, heading, speed, accuracy
    try {
      latitude = parseNumberInput(request.get('latitude'), 'latitude', -90, 90)
      longitude = parseNumberInput(request.get('longitude'), 'longitude', -180, 180)
      heading = parseNumberInput(request.get('heading'), 'heading', 0, 360)
      speed = parseNumberInput(request.get('speed'), 'speed', 0, Infinity)
      accuracy = parseNumberInput(request.get('accuracy'), 'accuracy', 0, Infinity)
    }
    catch (error) {
      if (error instanceof InputValidationError)
        return invalid(error.message)
      throw error
    }
    if (latitude === null || longitude === null)
      return invalid('latitude and longitude are required')

    const conflict = commerceAliasError(request, ['recorded_at'])
    if (conflict)
      return conflict

    const rawRecordedAt = request.get('recordedAt') ?? request.get('recorded_at')
    let recordedAt: string | undefined
    if (rawRecordedAt !== undefined && rawRecordedAt !== null && rawRecordedAt !== '') {
      if (typeof rawRecordedAt !== 'string' || rawRecordedAt.trim().length <= 10 || !isValidIsoTimestamp(rawRecordedAt))
        return invalid('recordedAt must be a valid ISO timestamp')
      recordedAt = rawRecordedAt.trim()
    }

    const result = await shippings.tracking.recordCourierPing({
      courierId: session.courierId,
      latitude,
      longitude,
      heading,
      speed,
      accuracy,
      // The device's own clock. A phone that buffered fixes through a tunnel
      // sends them late, and stamping them with arrival time would draw the
      // courier teleporting.
      recordedAt,
    })

    return response.json(result)
  },
})

function invalid(message: string): Response {
  return response.json({ message }, 422)
}
