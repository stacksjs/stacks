import type { CalendarDate, DateFormatPreset, DayOfWeek, DurationUnit, IanaTimeZone, IntervalSpec, LocalDateTimeResult } from '../src'
import { addDays, CarbonInterval, CarbonPeriod, DateTime, format, isCalendarDate, isTimeZone, isoInZone, localDateTime, now, startOfIsoWeek, todayIn, zonedTimeToUtc } from '../src'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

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

// Calendar helpers return CalendarDate and type guards narrow directly to CalendarDate / IanaTimeZone
const today = todayIn('Pacific/Auckland')
const tomorrow = addDays(today, 1)
const weekStart = startOfIsoWeek(today)
const local = localDateTime(new Date(), 'Europe/Berlin')
const preset: DateFormatPreset = 'YYYY-MM-DD HH:mm:ss'
const formatted: string = format(new Date(), preset, { tz: 'UTC' })

type _Today = Expect<Equal<typeof today, CalendarDate>>
type _Tomorrow = Expect<Equal<typeof tomorrow, CalendarDate>>
type _WeekStart = Expect<Equal<typeof weekStart, CalendarDate>>
type _Local = Expect<Equal<typeof local, LocalDateTimeResult>>

declare const raw: unknown

if (isCalendarDate(raw)) {
  const _d: CalendarDate = raw
  void _d
}

if (isTimeZone(raw)) {
  const _t: CalendarDate = todayIn(raw)
  void _t
}

void formatted

type _All = [_Today, _Tomorrow, _WeekStart, _Local]
export type { _All }
