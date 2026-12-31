import type { CalendarDate } from './calendar'
import type { IanaTimeZone } from './zone'
import { format } from './format'

export interface LocalDateTimeResult {
  date: CalendarDate
  time: `${number}:${number}`
  timeZone: IanaTimeZone
}

/** Resolve a site's clock, its organization's fallback, then UTC, from the same instant. */
export function localDateTime(instant: Date, ...timeZones: unknown[]): LocalDateTimeResult {
  if (!Number.isFinite(instant.getTime())) throw new RangeError('Invalid clock instant')

  for (const zone of [...timeZones, 'UTC']) {
    if (typeof zone !== 'string' || !zone.trim()) continue

    try {
      const timeZone = zone.trim() as IanaTimeZone
      const clock = format(instant, 'YYYY-MM-DD HH:mm', { tz: timeZone })
      return {
        date: clock.slice(0, 10) as CalendarDate,
        time: clock.slice(11) as `${number}:${number}`,
        timeZone,
      }
    }
    catch (error) {
      if (!(error instanceof RangeError)) throw error
    }
  }

  throw new RangeError('Cannot resolve a local clock')
}
