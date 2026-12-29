import type {
  BuildIcsRsvpReplyInput,
  CalendarFeedEvent,
  CalendarFeedHeaders,
  CalendarFeedOptions,
  CalendarLink,
  DayCode,
  IcsAttendeeRole,
  IcsEventStatus,
  IcsMethod,
  IcsPartstat,
  RecurrenceFrequency,
  RecurrenceRule,
} from '../src/index'
import { buildCalendarFeed, calendarFeedHeaders } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const _headers = calendarFeedHeaders('school.ics')
const _ct: 'text/calendar; charset=utf-8' = _headers['Content-Type']
const _cc: 'public, max-age=300' = _headers['Cache-Control']
void [_ct, _cc]

const _events: readonly CalendarFeedEvent[] = [
  {
    uid: 'evt-1',
    title: 'Launch',
    start: new Date('2026-10-12T17:00:00Z'),
    end: new Date('2026-10-12T18:00:00Z'),
    exdates: [new Date('2026-10-19T17:00:00Z')] as const,
  },
] as const

const _feedOpts: CalendarFeedOptions = {
  name: 'Team Calendar',
  events: _events,
}
const _ics = buildCalendarFeed(_feedOpts)
void _ics

const _day: DayCode = 'MO'
const _freq: RecurrenceFrequency = 'WEEKLY'
const _method: IcsMethod = 'REQUEST'
const _status: IcsEventStatus = 'CONFIRMED'
const _partstat: IcsPartstat = 'ACCEPTED'
const _role: IcsAttendeeRole = 'REQ-PARTICIPANT'
declare const _link: CalendarLink
declare const _rsvp: BuildIcsRsvpReplyInput
void [_day, _freq, _method, _status, _partstat, _role, _link, _rsvp]

type _Checks = [
  Expect<Equal<typeof _headers, CalendarFeedHeaders>>,
  Expect<Equal<DayCode, 'SU' | 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA'>>,
  Expect<Equal<RecurrenceFrequency, 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY'>>,
  Expect<Equal<RecurrenceRule['freq'], RecurrenceFrequency>>,
]

export type { _Checks }
