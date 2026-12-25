import { describe, expect, test } from 'bun:test'
import { buildIcsRsvpReply, parseIcsEvent } from '../src/parse'

describe('RFC 5545 VEVENT parsing & RFC 5546 iTIP RSVP replies', () => {
  test('parses a folded Google/Zoom VEVENT and generates an ACCEPTED METHOD:REPLY', () => {
    const raw = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'METHOD:REQUEST',
      'BEGIN:VEVENT',
      'UID:evt-99@example.com',
      'DTSTART:20261229T180000Z',
      'DTEND:20261229T183000Z',
      'SUMMARY:Design Review\\, Q1',
      'LOCATION:https://zoom.us/j/1234567890',
      'DESCRIPTION:Agenda:\\nReview inbox UX',
      '  and speed targets',
      'ORGANIZER;CN="Alex Rivera":mailto:alex@example.com',
      'ATTENDEE;CN="Chris";PARTSTAT=NEEDS-ACTION:mailto:chris@stacksjs.com',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')

    const parsed = parseIcsEvent(raw)
    expect(parsed).not.toBeNull()
    expect(parsed!.uid).toBe('evt-99@example.com')
    expect(parsed!.summary).toBe('Design Review, Q1')
    expect(parsed!.meetingUrl).toBe('https://zoom.us/j/1234567890')
    expect(parsed!.organizerEmail).toBe('alex@example.com')
    expect(parsed!.organizerName).toBe('Alex Rivera')
    expect(parsed!.attendees).toHaveLength(1)

    const rsvp = buildIcsRsvpReply({
      event: parsed!,
      attendeeEmail: 'chris@stacksjs.com',
      attendeeName: 'Chris',
      partstat: 'ACCEPTED',
    })
    expect(rsvp).toContain('METHOD:REPLY')
    expect(rsvp).toContain('UID:evt-99@example.com')
    expect(rsvp).toContain('ATTENDEE;PARTSTAT=ACCEPTED;CN="Chris":mailto:chris@stacksjs.com')
  })
})
