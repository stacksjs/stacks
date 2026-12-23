---
name: stacks-datetime
description: Use for dates and times - Carbon-like DateTime arithmetic/formatting, DST wall-clock zones, and YYYY-MM-DD calendar dates/ISO weeks.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks DateTime

Zero-dependency immutable `DateTime` class, token-based `format`/`parse`, DST-safe IANA zone conversion, `YYYY-MM-DD` calendar-date helpers, and cross-location scheduling/overlap utilities (`@stacksjs/datetime`).

## Key Paths

- Core package: `storage/framework/core/datetime/src/` (`index.ts`, `now.ts`, `format.ts`, `parse.ts`, `zone.ts`, `calendar.ts`, `local.ts`, `schedule.ts`)
- App timezone config: `config/app.ts`

## Quick Usage

```typescript
import {
  addCalendarMonths, addDays, DateTime, format, isCalendarDate, localDateTime,
  localTimeSpan, minutesUntil, now, parse, timeSpansOverlap, todayIn, zonedTimeToUtc,
} from '@stacksjs/datetime'

now().addDays(7).format('YYYY-MM-DD HH:mm', { locale: 'de', tz: 'Europe/Berlin' })
zonedTimeToUtc('2026-10-25T02:30', 'Europe/Berlin')     // DST-consistent earlier instant
addCalendarMonths(new Date('2026-01-31T00:00:00Z'), 1, { utc: true }) // clamps to Feb 28
todayIn('Pacific/Auckland', new Date())                 // 'YYYY-MM-DD'
const a = localTimeSpan('2026-10-25', '09:00', '10:00', siteTz, orgTz)
const overlaps = timeSpansOverlap(a, b)
```

## When to Read References

- Open [references/formatting-and-zones.md](references/formatting-and-zones.md) for all `DateTime` methods/getters, all format/parse tokens, DST edge tables for `zonedTimeToUtc`/`isoInZone`/`zoneOffsetMinutes`, `YYYY-MM-DD` calendar helpers, `parseSqlDate`, `localDateTime`, and `schedule.ts` (`parseWeeklySchedule`, `expandWeeklySchedule`, `localDateRange`, `netHoursBetween`, `ScheduleInputError`).

## Gotchas

- `DateTime` is immutable; `.month` and `DateTime.create(y, m)` are **1-based (1-12)**, `.dayOfWeek` is 0-6 (Sun-Sat), `.timestamp` is **milliseconds**, and `.isBetween(start, end)` is strictly exclusive.
- `DateTime.addMonths()` follows native `Date` overflow (Jan 31 + 1 month -> Mar 3); use `addCalendarMonths(date, count, { utc? })` when clamping to month end.
- `parse('2024-06-15')` (no format) parses as **local time** (deliberate fix over native UTC); validate impossible dates (like Feb 31) with `isCalendarDate()` first.
- Format tokens: `d` is narrow weekday (`"W"`), not day of month (`D`/`DD`); `Z` has no colon (`+0530`).
- Read SQL `DATE` columns with `parseSqlDate(value)` from `@stacksjs/database` (never `date.toISOString().slice(0, 10)`, which shifts a day east of UTC).
- For appointments across locations, convert with `localTimeSpan()` across neighboring local dates and compare via `timeSpansOverlap()` - never compare raw local clock strings.
