import type { DayOfWeek, DurationUnit, IanaTimeZone, IntervalSpec } from '../src'
import { CarbonInterval, CarbonPeriod, DateTime, isoInZone, now, todayIn, zonedTimeToUtc } from '../src'

const dt = now()
const dow: DayOfWeek = dt.dayOfWeek
void dow

const zoned: DateTime = new DateTime('2026-06-01', undefined, 'America/New_York').tz('Europe/Berlin')
const tz: IanaTimeZone = 'Asia/Tokyo'
const customTz: IanaTimeZone = 'Pacific/Chatham'
void [zoned, tz, customTz]

void dt.startOfWeek(0)
void dt.endOfWeek(6)
void zonedTimeToUtc('2026-10-01T20:00:00', 'America/New_York')
void isoInZone(new Date(), 'UTC')
void todayIn('Pacific/Auckland')

const unit: DurationUnit = 'days'
const spec: IntervalSpec = '2 days'
void CarbonInterval.fromString(spec)
void CarbonInterval.fromString('15m')
void CarbonInterval.fromString('PT1H30M')
void CarbonPeriod.create('2026-01-01', '1 day', '2026-01-10')
void unit

export function invalidDayOfWeekRejected(): void {
  // @ts-expect-error day of week must be 0..6
  void dt.startOfWeek(7)
  // @ts-expect-error day of week must be 0..6
  void dt.endOfWeek(-1)
}
