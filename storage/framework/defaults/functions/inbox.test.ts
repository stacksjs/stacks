import { describe, expect, it } from 'bun:test'
import { mapDashboardInboxEntry, normalizeInboxPreview, parseInboxSender, useInbox } from './inbox'

describe('dashboard inbox mapping', () => {
  it('prefers the structured sender name', () => {
    expect(parseInboxSender('sender@example.com', 'Sender Name')).toEqual({
      name: 'Sender Name',
      email: 'sender@example.com',
    })
  })

  it('parses a mailbox sender string', () => {
    expect(parseInboxSender('"Sender Name" <sender@example.com>')).toEqual({
      name: 'Sender Name',
      email: 'sender@example.com',
    })
  })

  it('maps an inbox entry without synthetic message metadata', () => {
    expect(mapDashboardInboxEntry({
      messageId: 'message-1',
      from: 'sender@example.com',
      subject: '',
      date: '2026-07-29T12:00:00.000Z',
      read: false,
      hasAttachments: true,
    })).toEqual({
      id: 'message-1',
      from: 'sender@example.com',
      email: 'sender@example.com',
      subject: '(no subject)',
      preview: '',
      bodyHtml: '',
      bodyText: '',
      date: '2026-07-29T12:00:00.000Z',
      read: false,
      hasAttachments: true,
      attachments: [],
      detailsLoaded: false,
    })
  })

  it('normalizes legacy MIME preambles in stored previews', () => {
    expect(mapDashboardInboxEntry({
      messageId: 'message-2',
      from: 'sender@example.com',
      subject: 'Sign in',
      preview: '--boundary Content-Type: text/plain; charset=utf-8 Content-Transfer-Encoding: quoted-printable Great news=E2=80=94your account is ready.',
      date: '2026-07-29T12:00:00.000Z',
    }).preview).toBe('Great news—your account is ready.')
  })

  it('bounds browser-safe preview normalization', () => {
    expect(normalizeInboxPreview('<p>Hello from the inbox</p>', 10)).toBe('Hello from')
  })
})

it('keeps the newest selection and respects closing during a pending open', async () => {
  const previous = globalThis.fetch
  const pending = new Map<string, (value: Response) => void>()
  globalThis.fetch = (url => new Promise<Response>(resolve => {
    pending.set(String(url).split('/').at(-1)!, resolve)
  })) as typeof fetch
  try {
    const inbox = useInbox()
    const first = inbox.openEmail('first')
    const second = inbox.openEmail('second')
    pending.get('second')!(Response.json({ message: { id: 'second' } }))
    await second
    pending.get('first')!(Response.json({ message: { id: 'first' } }))
    await first
    expect(inbox.selected.value?.id).toBe('second')

    const third = inbox.openEmail('third')
    inbox.closeEmail()
    pending.get('third')!(Response.json({ message: { id: 'third' } }))
    await third
    expect(inbox.selected.value).toBeNull()
  }
  finally {
    globalThis.fetch = previous
  }
})

it('keeps the latest inbox refresh when the previous request finishes last', async () => {
  const previous = globalThis.fetch
  const pending: Array<(value: Response) => void> = []
  globalThis.fetch = Object.assign(() => new Promise<Response>(resolve => pending.push(resolve)), previous)
  try {
    const inbox = useInbox()
    const first = inbox.fetchEmails()
    const second = inbox.fetchEmails()
    pending[1]!(Response.json({ messages: [], total: 0 }))
    await second
    pending[0]!(Response.json({ messages: [{ id: 'deleted' }], total: 1 }))
    await first
    expect(inbox.emails.value).toEqual([])
    expect(inbox.total.value).toBe(0)
  }
  finally {
    globalThis.fetch = previous
  }
})

it('extracts an angle-bracket mailbox when the sender has no display name', () => {
  expect(parseInboxSender('  <sender@example.test>  ')).toEqual({
    name: 'sender@example.test',
    email: 'sender@example.test',
  })
})

it('preserves native emoji alongside quoted-printable text and at preview boundaries', () => {
  expect(normalizeInboxPreview('Hi 👋 caf=C3=A9')).toBe('Hi 👋 café')
  expect(normalizeInboxPreview('Hi 👋 there', 4)).toBe('Hi 👋')
  expect(normalizeInboxPreview('Content-Transfer-Encoding: quoted-printable code=3D42')).toBe('code=42')
})

it('leaves ordinary text comparisons and query strings intact', () => {
  expect(normalizeInboxPreview('5 < 8 and 10 > 3, order?id=42')).toBe('5 < 8 and 10 > 3, order?id=42')
})
