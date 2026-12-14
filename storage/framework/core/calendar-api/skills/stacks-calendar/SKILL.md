---
name: stacks-calendar
description: Use for calendar links, ICS export, subscribable event feeds, and recurrence expansion. Covers @stacksjs/calendar-api.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Calendar

Use `@stacksjs/calendar-api` for add-to-calendar links, downloadable ICS,
subscribable feeds and the supported server-side recurrence subset. A calendar
export is different from a scheduler task or a provider calendar CRUD API.

## Single-event links and files

~~~ts
import { exportCalendarGoogle, exportCalendarIcs, exportCalendarIcsBody } from '@stacksjs/calendar-api'

const event = {
  title: 'Team meeting',
  description: 'Weekly standup',
  from: new Date('2026-10-12T17:00:00Z'),
  to: new Date('2026-10-12T18:00:00Z'),
  timezone: 'America/New_York',
  allDay: false,
}
const googleUrl = exportCalendarGoogle(event)
const downloadUrl = exportCalendarIcs(event)
const fileBody = exportCalendarIcsBody(event)
~~~

Google/Outlook/Yahoo exports return provider compose URLs. exportCalendarIcs
returns a base64 data URL for an anchor; exportCalendarIcsBody returns raw
text/calendar for a route or mail attachment. Do not serve the data URL string
as if it were an ICS file. The single-event CalendarLink source type has from/to,
title, required allDay and optional description/address/timezone; the root entry
does not re-export that type. Infer a literal or read src/types.ts when extending
the package.

Single-event exports write a timed event as UTC instants (`...Z`), so a link
means the same on every host; `timezone` only sets the zone Google's compose
screen displays it in. All-day dates are the UTC calendar dates of from/to.
The ICS body escapes and folds its text as the feed builder does. Its UID
derives from the event's instants and title, so editing those changes the
UID. Do not promise subscription update semantics from a generated
single-event link; use the feed builder for stable records.

## Native subscribable feeds

buildCalendarFeed({ name, events, timezone?, refreshInterval?, prodId? }) returns
a complete VCALENDAR body. Use calendarFeedHeaders for the response and an
authorized route for private calendars. CalendarFeedEvent has a stable uid,
title/start/end plus optional allDay/description/location/url/rrule/sequence/
updatedAt. Keep uid stable, increment sequence and update updatedAt on edits.

The builder escapes ICS text and folds UTF-8 lines. Times are UTC; timezone is
advisory calendar metadata. All-day feed end dates are inclusive input, converted
to exclusive DTEND. Individual client refresh cadence is outside the framework's
control, even when the feed declares a suggested interval.

## Recurrence

parseRRule(value) returns a RecurrenceRule, or null for any rule it cannot
follow exactly: an unsupported frequency or part (BYMONTH, BYSETPOS, BYWEEKNO,
BYYEARDAY, BYHOUR...), a combination RFC 5545 rules out or this subset does
not cover, or a value it cannot read. Null means "do not expand this here",
never "expanded without the part". expandRecurrence(rule, dtstart, windowStart,
windowEnd) returns matching UTC start instants, capped at 1000.

The subset: DAILY/WEEKLY/MONTHLY/YEARLY, INTERVAL, COUNT or UNTIL, WKST, BYDAY
(a filter for DAILY and WEEKLY; within a month, `MO` is every Monday and `2TU`
or `-1FR` an ordinal) and BYMONTHDAY for DAILY or MONTHLY (`-1` is the last
day). Weeks start on WKST, Monday by default, as clients expand them. YEARLY
repeats dtstart's date, skipping years without it (Feb 29). Callers own
timezone interpretation and DST policy.

## Gotchas

- `exportCalendarIcs` returns a base64 `data:` URL for an anchor tag; use `exportCalendarIcsBody` when returning raw `text/calendar` from an HTTP route or email attachment.
- `parseRRule` returns `null` for unsupported RFC 5545 parts (`BYMONTH`, `BYSETPOS`, `BYWEEKNO`, `BYYEARDAY`, `BYHOUR`); treat `null` as "cannot expand", never as partial expansion.
- `expandRecurrence` caps output at 1,000 UTC instants and leaves DST/timezone interpretation to the caller.
- Single-event links derive their UID from title and timestamps; use `buildCalendarFeed` with stable `uid` and incrementing `sequence` for updatable subscriptions.

## Sources and evidence

`storage/framework/core/calendar-api/src/index.ts`, types.ts, feed.ts,
recurrence.ts and generators/ own the contracts. Retained tests:
core/calendar-api/tests/calendar.test.ts and feed-recurrence.test.ts.
For scheduled application work use stacks-scheduler; for a calendar extension's
models/dashboard use its installed package metadata, not a fictional calendar
API in this small export package.
