/**
 * Delivery and pickup ETA arrival window calculator.
 *
 * Computes honest `[earliest, latest]` ISO arrival windows from prep time,
 * ride estimates, scheduled slots, or live courier GPS ETAs, sliding overdue
 * windows forward so a live estimate never ends in the past.
 */

export interface ArrivalWindow {
  /** ISO-8601 instant. */
  earliest: string
  /** ISO-8601 instant. */
  latest: string
}

export interface ArrivalInput {
  /** 'DELIVERY' | 'PICKUP' | 'DINE_IN' as stored on the order. */
  orderType: string
  placedAt: unknown
  /** Initial estimate in minutes from placement. */
  estimatedMinutes: number
  /** Buyer's scheduled target instant, when set. */
  scheduledFor: string | null
  /** Live courier ETA instant once a courier is en route. */
  etaAt: unknown
  now?: Date
}

export interface RideMinutesConfig {
  standard: number
  priority: number
}

export interface ArrivalWindowOptions {
  liveSpreadMs?: { before: number, after: number }
  scheduledSpreadMs?: number
}

const MINUTE = 60_000

/** Default ride time added before a courier's live ETA replaces it. */
export const DEFAULT_RIDE_MINUTES: RideMinutesConfig = { standard: 12, priority: 8 } as const

const DEFAULT_LIVE_SPREAD = { before: 3 * MINUTE, after: 7 * MINUTE }
const DEFAULT_SCHEDULED_SPREAD = 30 * MINUTE

/** First total estimate in minutes: prep time plus ride time for deliveries. */
export function firstEstimateMinutes(
  prepMinutes: number,
  fulfilment: string,
  speed: 'standard' | 'priority' = 'standard',
  rideMinutes: RideMinutesConfig = DEFAULT_RIDE_MINUTES,
): number {
  return prepMinutes + (fulfilment === 'delivery' ? rideMinutes[speed] : 0)
}

/** Parse ISO-8601 or bare SQLite UTC timestamp (`YYYY-MM-DD HH:MM:SS`) to epoch ms. */
export function parseOrderInstant(value: unknown): number | null {
  if (value == null || value === '')
    return null

  const text = String(value)
  const parsed = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(' ', 'T')}Z`)
  return Number.isFinite(parsed) ? parsed : null
}

export function arrivalWindow(input: ArrivalInput, options: ArrivalWindowOptions = {}): ArrivalWindow | null {
  if (input.orderType === 'DINE_IN')
    return null

  const liveSpread = options.liveSpreadMs ?? DEFAULT_LIVE_SPREAD
  const scheduledSpread = options.scheduledSpreadMs ?? DEFAULT_SCHEDULED_SPREAD

  const now = (input.now ?? new Date()).valueOf()
  const buildWindow = (earliest: number, latest: number): ArrivalWindow => {
    const shift = Math.max(0, now - latest + MINUTE)
    return {
      earliest: new Date(earliest + shift).toISOString(),
      latest: new Date(latest + shift).toISOString(),
    }
  }

  const eta = parseOrderInstant(input.etaAt)
  if (eta !== null)
    return buildWindow(eta - liveSpread.before, eta + liveSpread.after)

  const scheduled = parseOrderInstant(input.scheduledFor)
  if (scheduled !== null)
    return buildWindow(scheduled, scheduled + scheduledSpread)

  const placed = parseOrderInstant(input.placedAt)
  if (placed === null || !(input.estimatedMinutes > 0))
    return null

  const expected = placed + input.estimatedMinutes * MINUTE
  const spread = Math.min(30 * MINUTE, Math.max(10 * MINUTE, Math.round(input.estimatedMinutes / 4) * MINUTE))
  return buildWindow(expected, expected + spread)
}
