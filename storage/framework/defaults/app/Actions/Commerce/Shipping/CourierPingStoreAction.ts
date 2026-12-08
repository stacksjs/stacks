import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { shippings } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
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

    const latitude = numeric(request.get('latitude'))
    const longitude = numeric(request.get('longitude'))

    if (latitude == null || latitude < -90 || latitude > 90)
      return invalid('latitude must be a number between -90 and 90')

    if (longitude == null || longitude < -180 || longitude > 180)
      return invalid('longitude must be a number between -180 and 180')

    const heading = numeric(request.get('heading'))
    if (heading !== null && (heading < 0 || heading > 360))
      return invalid('heading must be a number between 0 and 360')

    const speed = numeric(request.get('speed'))
    if (speed !== null && speed < 0)
      return invalid('speed must be a non-negative number')

    const accuracy = numeric(request.get('accuracy'))
    if (accuracy !== null && accuracy < 0)
      return invalid('accuracy must be a non-negative number')

    const rawRecordedAt = request.get('recordedAt')
    let recordedAt: string | undefined
    if (rawRecordedAt !== undefined && rawRecordedAt !== null && rawRecordedAt !== '') {
      if (typeof rawRecordedAt !== 'string' || Number.isNaN(new Date(rawRecordedAt).getTime()))
        return invalid('recordedAt must be a valid ISO timestamp')
      recordedAt = rawRecordedAt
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

function numeric(value: unknown): number | null {
  if (value === null || value === undefined || value === '')
    return null

  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function invalid(message: string): Response {
  return response.json({ message }, 422)
}
