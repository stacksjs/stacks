import { describe, expect, it } from 'bun:test'
import { ImapServer } from '../src/imap/imap-server'
import { SmtpServer } from '../src/imap/smtp-server'

function createMockS3(objects: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(objects))
  const putCalls: Array<{ key: string, body: string }> = []
  const deleteCalls: string[] = []
  let listAllCalls = 0

  return {
    store,
    putCalls,
    deleteCalls,
    get listAllCalls() { return listAllCalls },
    client: {
      async listAllObjects({ prefix = '' }: { bucket: string, prefix?: string, maxKeys?: number }) {
        listAllCalls++
        const result: Array<{ Key: string, Size: number, LastModified: Date }> = []
        for (const [key, body] of store.entries()) {
          if (key.startsWith(prefix)) {
            result.push({ Key: key, Size: Buffer.byteLength(body, 'utf8'), LastModified: new Date('2026-06-15T12:00:00Z') })
          }
        }
        return result
      },
      async list({ prefix = '' }: { bucket: string, prefix?: string, maxKeys?: number }) {
        const result: Array<{ Key: string, Size: number, LastModified: Date }> = []
        for (const [key, body] of store.entries()) {
          if (key.startsWith(prefix)) {
            result.push({ Key: key, Size: Buffer.byteLength(body, 'utf8'), LastModified: new Date('2026-06-15T12:00:00Z') })
          }
        }
        return result
      },
      async getObject(_bucket: string, key: string) {
        const val = store.get(key)
        if (val === undefined) throw new Error(`NoSuchKey: ${key}`)
        return val
      },
      async putObject({ key, body }: { bucket: string, key: string, body: string, contentType?: string }) {
        store.set(key, body)
        putCalls.push({ key, body })
      },
      async deleteObject(_bucket: string, key: string) {
        store.delete(key)
        deleteCalls.push(key)
      },
    },
  }
}

describe('Wave 3 IMAP & SMTP Hardening (#3, #6, #14, #15, #16, #25, #26, #29, #30)', () => {
  it('#3: tombstones shared incoming/ keys per user on MOVE/EXPUNGE so other recipients keep their copy, and matches Cc/Delivered-To', async () => {
    const mock = createMockS3({
      'incoming/shared-1': 'From: sender@ext.test\r\nTo: alice@example.com\r\nCc: bob@example.com\r\nSubject: Team\r\n\r\nHello both',
      'incoming/bcc-1': 'From: sender@ext.test\r\nTo: list@example.com\r\nDelivered-To: bob@example.com\r\nSubject: BCC\r\n\r\nHidden copy',
    })

    const imap = new ImapServer({
      bucket: 'mail-bucket',
      domain: 'example.com',
      users: {
        alice: { password: 'pw1', email: 'alice@example.com' },
        bob: { password: 'pw2', email: 'bob@example.com' },
      },
      allowInsecureAuth: true,
    }) as any
    imap.s3 = mock.client

    const sent: string[] = []
    imap.send = (_s: unknown, msg: string) => { sent.push(msg) }

    const aliceSession: any = { id: 'a1', state: 'authenticated', email: 'alice@example.com', buffer: '' }
    const bobSession: any = { id: 'b1', state: 'authenticated', email: 'bob@example.com', buffer: '' }

    // Bob sees both Cc and Delivered-To messages
    await imap.handleSelect(bobSession, 'B1', 'INBOX')
    expect(imap.getMessagesForFolder('bob@example.com', 'INBOX').map((m: any) => m.key).sort()).toEqual([
      'incoming/bcc-1',
      'incoming/shared-1',
    ])

    // Alice selects INBOX and moves shared-1 to Trash
    await imap.handleSelect(aliceSession, 'A1', 'INBOX')
    expect(imap.getMessagesForFolder('alice@example.com', 'INBOX').map((m: any) => m.key)).toEqual(['incoming/shared-1'])
    await imap.handleMove(aliceSession, 'A2', '1 Trash')

    // Shared S3 object MUST NOT be deleted; Alice got a per-user tombstone instead
    expect(mock.deleteCalls).not.toContain('incoming/shared-1')
    expect(mock.store.has('incoming/shared-1')).toBe(true)

    // Alice no longer sees shared-1 on reload, while Bob still sees it
    await imap.handleSelect(aliceSession, 'A3', 'INBOX')
    expect(imap.getMessagesForFolder('alice@example.com', 'INBOX')).toHaveLength(0)

    await imap.handleSelect(bobSession, 'B2', 'INBOX')
    expect(imap.getMessagesForFolder('bob@example.com', 'INBOX').map((m: any) => m.key)).toContain('incoming/shared-1')
  })

  it('#6 & #25: SMTP rejects spoofed/multiple/missing From or Sender headers with 550 5.7.1 and stores sent mail under users/<email>/sent/', async () => {
    const smtp = new SmtpServer({
      port: 0,
      domain: 'example.com',
      users: { alice: { password: 'pw', email: 'alice@example.com' } },
      sentBucket: 'mail-bucket',
    }) as any

    const mockS3 = createMockS3()
    smtp.s3 = mockS3.client
    let sesCalls = 0
    smtp.ses = {
      async sendRawEmail() {
        sesCalls++
        return { MessageId: 'ses-123' }
      },
    }

    const replies: string[] = []
    smtp.send = (_s: unknown, msg: string) => { replies.push(msg) }

    const makeSession = (raw: string): any => ({
      id: 's1',
      state: 'data',
      authenticated: true,
      email: 'alice@example.com',
      mailFrom: 'alice@example.com',
      rcptTo: ['bob@external.test'],
      dataChunks: [raw],
      dataBytes: raw.length,
      buffer: '',
      socket: { destroyed: false, writable: true },
    })

    // Spoofed From header
    await smtp.sendEmail(makeSession('From: ceo@example.com\r\nSubject: Wire\r\n\r\nPay now'))
    expect(replies.at(-1)).toStartWith('550 5.7.1')
    expect(sesCalls).toBe(0)

    // Multiple From headers
    await smtp.sendEmail(makeSession('From: alice@example.com\r\nFrom: ceo@example.com\r\nSubject: Dual\r\n\r\nHi'))
    expect(replies.at(-1)).toStartWith('550 5.7.1')
    expect(sesCalls).toBe(0)

    // Spoofed Sender header
    await smtp.sendEmail(makeSession('From: alice@example.com\r\nSender: ceo@example.com\r\nSubject: Spoof\r\n\r\nHi'))
    expect(replies.at(-1)).toStartWith('550 5.7.1')
    expect(sesCalls).toBe(0)

    // Matching From header succeeds and stores in users/<encoded-email>/sent/
    await smtp.sendEmail(makeSession('From: "Alice" <alice@example.com>\r\nSubject: Legit\r\n\r\nHello'))
    expect(replies.at(-1)).toContain('250 OK Message accepted')
    expect(sesCalls).toBe(1)
    const sentKeys = mockS3.putCalls.map(c => c.key)
    expect(sentKeys).toHaveLength(1)
    expect(sentKeys[0]).toStartWith('users/alice%40example.com/sent/')
  })

  it('#15: IMAP rejects invalid tags, control characters in mailbox names, and malformed flags', async () => {
    const imap = new ImapServer({
      bucket: 'mail-bucket',
      domain: 'example.com',
      users: { alice: { password: 'pw', email: 'alice@example.com' } },
      allowInsecureAuth: true,
    }) as any
    imap.s3 = createMockS3().client

    const sent: string[] = []
    imap.send = (_s: unknown, msg: string) => { sent.push(msg) }

    const session: any = {
      id: 's1',
      state: 'selected',
      email: 'alice@example.com',
      selectedMailbox: 'INBOX',
      buffer: '',
      socket: { destroyed: false, writable: true },
    }

    // Invalid tag with disallowed characters (* or +)
    await imap.processCommand(session, 'A+1 NOOP')
    expect(sent.at(-1)).toBe('* BAD Invalid command tag')

    // Invalid flag injection in STORE
    await imap.handleStore(session, 'A2', '1 +FLAGS (\\Seen)BAD)')
    expect(sent.at(-1)).toContain('BAD')

    // Control character in mailbox name in STATUS
    await imap.handleStatus(session, 'A3', '"INBOX\n* OK injected" (MESSAGES)')
    expect(sent.at(-1)).toBe('A3 BAD Invalid mailbox name')
  })

  it('#16 & #26 & #29 & #30: uses listAllObjects, deduplicates concurrent categorization, normalizes cacheTimestamp keys, supports UNSELECT/CLOSE silent expunge, and keeps UIDNEXT monotonic', async () => {
    const mock = createMockS3({
      'incoming/social-1': 'From: notify@facebookmail.com\r\nTo: alice@example.com\r\nSubject: Friend\r\n\r\nHi',
      'users/alice%40example.com/inbox/priv-1': 'From: x@y.test\r\nTo: alice@example.com\r\nSubject: Priv\r\n\r\nBody',
    })

    const imap = new ImapServer({
      bucket: 'mail-bucket',
      domain: 'example.com',
      users: { alice: { password: 'pw', email: 'alice@example.com' } },
      allowInsecureAuth: true,
      categorization: { enabled: true },
    }) as any
    imap.s3 = mock.client

    const sent: string[] = []
    imap.send = (_s: unknown, msg: string) => { sent.push(msg) }

    const session: any = { id: 's1', state: 'authenticated', email: 'alice@example.com', buffer: '' }

    // Concurrent SELECT / auto-categorization should not duplicate category copy
    await Promise.all([
      imap.handleSelect(session, 'A1', 'inbox'),
      imap.loadMessages(session, true),
    ])
    expect(mock.listAllCalls).toBeGreaterThan(0)
    const socialCopies = mock.putCalls.filter(c => c.key.startsWith('users/alice%40example.com/categories/social/'))
    expect(socialCopies).toHaveLength(1)

    // #29: cacheTimestamp uses normalized uppercased folder key matching cacheOrder
    expect(imap.cacheTimestamp.has('alice@example.com:INBOX')).toBe(true)
    expect(imap.cacheTimestamp.has('alice@example.com:inbox')).toBe(false)

    // #30: UNSELECT deselects without expunging \Deleted messages
    const inboxMsgs = imap.getMessagesForFolder('alice@example.com', 'INBOX')
    const privSeq = inboxMsgs.findIndex((m: any) => m.key === 'users/alice%40example.com/inbox/priv-1') + 1
    expect(privSeq).toBeGreaterThan(0)
    await imap.handleStore(session, 'A2', `${privSeq} +FLAGS (\\Deleted)`)
    sent.length = 0
    await imap.processCommand(session, 'A3 UNSELECT')
    expect(session.state).toBe('authenticated')
    expect(session.selectedMailbox).toBeUndefined()
    expect(sent.at(-1)).toBe('A3 OK UNSELECT completed')
    expect(mock.deleteCalls).toHaveLength(0)

    // #30: CLOSE silently expunges \Deleted messages (no untagged EXPUNGE) and keeps UIDNEXT monotonic
    await imap.handleSelect(session, 'A4', 'INBOX')
    const uidBeforeClose = imap.getUidCounterForFolder('alice@example.com', 'INBOX')
    sent.length = 0
    await imap.handleClose(session, 'A5')
    expect(sent.some(line => line.includes('EXPUNGE'))).toBe(false)
    expect(sent.at(-1)).toBe('A5 OK CLOSE completed')
    expect(mock.deleteCalls).toContain('users/alice%40example.com/inbox/priv-1')

    await imap.handleSelect(session, 'A6', 'INBOX')
    const uidAfterClose = imap.getUidCounterForFolder('alice@example.com', 'INBOX')
    expect(uidAfterClose).toBeGreaterThanOrEqual(uidBeforeClose)
  })
})
