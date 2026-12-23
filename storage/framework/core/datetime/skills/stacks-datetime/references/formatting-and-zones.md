# DateTime API, Tokens, Timezones, Calendar Dates, and Scheduling Reference

## Contents
- [`DateTime` class (`now.ts`)](#datetime-class-nowts)
- [Format tokens and standalone `format()` / `parse()`](#format-tokens-and-standalone-format--parse)
- [Named-zone instants (`zonedTimeToUtc`, `isoInZone`, `zoneOffsetMinutes`)](#named-zone-instants-zonedtimetoutc-isoinzone-zoneoffsetminutes)
- [Calendar dates (`YYYY-MM-DD`) and `parseSqlDate`](#calendar-dates-yyyy-mm-dd-and-parsesqldate)
- [Site clocks (`localDateTime`) and schedule/overlap helpers (`schedule.ts`)](#site-clocks-localdatetime-and-scheduleoverlap-helpers-schedulets)

## `DateTime` class (`now.ts`)

Immutable Carbon-inspired wrapper (every arithmetic/setter/boundary call returns a new instance):
- **Construction:** `new DateTime(input?, format?)`, `DateTime.now()`, `now()`, `DateTime.create(year, month1Based, day, h, m, s)`, `DateTime.fromDate(date)`, `DateTime.parse(str, format?)`.
- **Getters:** `.year`, `.month` (1-12), `.day` (1-31), `.hour`, `.minute`, `.second`, `.dayOfWeek` (0=Sun..6=Sat), `.timestamp` (ms).
- **Formatting:** `.format(fmt, localeOrOpts?)`, `.toDateString()` (`YYYY-MM-DD`), `.toTimeString()` (`HH:mm:ss`), `.toDateTimeString()` / `.toString()` (`YYYY-MM-DD HH:mm:ss`), `.toISOString()` / `.toJSON()`, `.toNativeDate()`, `.valueOf()`.
- **Arithmetic:** `addSeconds`/`subSeconds`, `addMinutes`/`subMinutes`, `addHours`/`subHours`, `addDays`/`subDays`, `addWeeks`/`subWeeks`, `addMonths`/`subMonths` (native `Date.setMonth` overflow - use `addCalendarMonths(date, count, { utc? })` to clamp Jan 31 -> Feb 28/29), `addYears`/`subYears`.
- **Boundaries & setters:** `startOfDay`/`endOfDay`, `startOfMonth`/`endOfMonth`, `startOfYear`/`endOfYear`; `setYear`, `setMonth` (1-based), `setDay`, `setHour`, `setMinute`, `setSecond`.
- **Compare & diff (accept `DateTime | Date`):** `isBefore`, `isAfter`, `isSame`, `isSameDay`, `isBetween` (strictly exclusive), `isPast`, `isFuture`, `isToday`, `isLeapYear`; signed `diffInSeconds`, `diffInMinutes`, `diffInHours`, `diffInDays`.

## Format tokens and standalone `format()` / `parse()`

```typescript
import { dateFormat, format, parse } from '@stacksjs/datetime'

format(new Date(), 'YYYY-MM-DD HH:mm Z', { locale: 'en', tz: 'America/New_York' })
parse('2024-06-15')                                  // LOCAL midnight (deliberate fix vs native UTC)
parse('15/06/2024', 'DD/MM/YYYY')
parse('2024-06-15 10:30 +0530', 'YYYY-MM-DD HH:mm Z')
```

Tokens (matched longest-first): `YYYY`, `YY` (70-99 -> 1900s, 00-69 -> 2000s), `MMMM`, `MMM`, `MM`, `M`, `DD`, `D`, `dddd`, `ddd`, `d` (narrow weekday, e.g. `W`), `HH`, `H`, `hh`, `h`, `mm`, `m`, `ss`, `s`, `A`, `a`, `Z` (`+HHMM`, no colon). Default format `'YYYY-MM-DD'`, default locale `'en'`. `parse()` throws when a format string does not match, but calendar fields still normalize through native `Date` (validate impossible dates like Feb 31 separately).

## Named-zone instants (`zonedTimeToUtc`, `isoInZone`, `zoneOffsetMinutes`)

- `zonedTimeToUtc(wallClock, timeZone)`: converts offset-less wall clock in an IANA zone to UTC `Date`, rejecting impossible calendar/clock fields. Uses RFC 5545 / Temporal `'compatible'` DST rule in every zone:
  - Repeated fall-back hour (e.g. `2026-10-25T02:30` `Europe/Berlin`, `2026-11-01T01:30` `America/New_York`): returns the **earlier** instant (`00:30Z` / `05:30Z`).
  - Skipped spring-forward hour (e.g. `2026-03-29T02:30` `Europe/Berlin`, `2026-03-08T02:30` `America/New_York`): reads with the pre-gap offset (`03:30` post-gap).
- `isoInZone(instant, timeZone)` preserves the zone offset (and seconds for expanded ISO years); `zoneOffsetMinutes(instant, timeZone)` supports era-aware offsets including year 0/BCE.
- `addCalendarMonths(date, count, { utc? })` clones and clamps day of month (0-month shift preserves exact instant; throws `RangeError` if out of range).

## Calendar dates (`YYYY-MM-DD`) and `parseSqlDate`

```typescript
import { addDays, daysBetween, isCalendarDate, isTimeZone, minutesUntil, startOfIsoWeek, todayIn } from '@stacksjs/datetime'
import { parseSqlDate, parseSqlDateTime } from '@stacksjs/database'

isCalendarDate('2026-02-31')                                  // false (type guard)
isTimeZone('Europe/Berlin')                                   // true (type guard)
todayIn('Pacific/Auckland', now)                              // '2026-10-19' (0000..9999 only)
addDays('2026-12-31', 1)                                      // '2027-01-01' (refuses past 9999-12-31)
daysBetween('2026-10-18', '2026-10-25')                       // 7 (signed)
startOfIsoWeek('2026-10-18')                                  // '2026-10-12' (Monday)
minutesUntil('2026-10-25', '09:00', 'Europe/Berlin', now)     // DST-accurate fractional minutes (negative if past)
```
All calendar helpers throw `RangeError` for impossible dates, malformed `HH:mm`/`HH:mm:ss`, unknown zones, or invalid instants. Validate with `isCalendarDate`/`isTimeZone` first.

**SQL `DATE` columns:** drivers return `Date` at UTC midnight (Postgres) or local midnight (others), so `.toISOString().slice(0, 10)` shifts a day east of UTC. Use `parseSqlDate(value)` from `@stacksjs/database` (returns `YYYY-MM-DD | null`).

## Site clocks (`localDateTime`) and schedule/overlap helpers (`schedule.ts`)

- `localDateTime(instant, ...timeZones)` (`local.ts`): picks the first valid IANA zone (e.g. site zone, then org zone, else UTC) -> `{ date, time, timeZone }` (`YYYY-MM-DD` / `HH:mm`; for local schedule comparison, not elapsed duration).
- `schedule.ts`: `parseWeeklySchedule`, `expandWeeklySchedule`, `clockMinutes`, `addClockMinutes`, `timeWindowsCover`, `localDateRange(from, to, ...zones)` (0101-01-01..9999-12-30 inclusive calendar days -> exclusive-end UTC instant range), `netHoursBetween(start, end, breaks)` (full precision, round at display/money boundary), `localTimeSpan(date, start, end, ...zones)` (supports overnight next-day ends; rejects equal/non-positive intervals), `timeSpansOverlap(first, second)` (half-open intervals; adjacent sessions do not conflict). Validation failures throw `ScheduleInputError` (status 422).
- Cross-timezone conflict checks: query neighboring local dates first, convert each appointment with `localTimeSpan`, then compare with `timeSpansOverlap` - never compare local clock strings from different zones.
