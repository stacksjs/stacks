import { describe, expect, it } from 'bun:test'
import * as net from 'node:net'
import { ImapServer } from '../src/imap/imap-server'
import { SmtpServer } from '../src/imap/smtp-server'

function createMockS3(objects: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(objects))
  const putCalls: Array<{ key: string, body: string }> = []
  const deleteCalls: string[] = []
  let getCalls = 0

  return {
    store,
    putCalls,
    deleteCalls,
    get getCalls() { return getCalls },
    client: {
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
        getCalls++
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

describe('Wave 2 IMAP & SMTP Hardening (#36, #37, #40, #41, #42, #56, #57)', () => {
  it('#36: blocks unauthenticated CLOSE state promotion and enforces email presence on all authenticated handlers', async () => {
    const imap = new ImapServer({
      bucket: 'test-bucket',
      domain: 'example.com',
      users: { alice: { password: 'secret', email: 'alice@example.com' } },
      allowInsecureAuth: true,
    }) as any

    const sent: string[] = []
    imap.send = (_s: unknown, msg: string) => { sent.push(msg) }

    const session: any = {
      id: 'unauth-1',
      state: 'not_authenticated',
      buffer: '',
      socket: { remoteAddress: '127.0.0.1', destroyed: false },
    }

    // Attempt unauthenticated CLOSE — must NOT promote state to 'authenticated'
    await imap.handleClose(session, 'A1')
    expect(session.state).toBe('not_authenticated')
    expect(sent.at(-1)).toBe('A1 NO Must select mailbox first')

    // Subsequent authenticated commands must still be denied
    await imap.handleList(session, 'A2', '"" "*"')
    expect(sent.at(-1)).toBe('A2 NO Must authenticate first')

    await imap.handleSelect(session, 'A3', 'INBOX')
    expect(sent.at(-1)).toBe('A3 NO Must authenticate first')

    await imap.handleAppend(session, 'A4', 'INBOX {5}')
    expect(sent.at(-1)).toBe('A4 NO Must authenticate first')

    await imap.handleIdle(session, 'A5')
    expect(sent.at(-1)).toBe('A5 NO Must authenticate first')

    await imap.handleNamespace(session, 'A6')
    expect(sent.at(-1)).toBe('A6 NO Must authenticate first')

    // Even if state were somehow 'authenticated' without email, handlers reject
    const brokenSession: any = { id: 'broken', state: 'authenticated', email: undefined, buffer: '' }
    await imap.handleList(brokenSession, 'B1', '"" "*"')
    expect(sent.at(-1)).toBe('B1 NO Must authenticate first')
    await imap.handleCreate(brokenSession, 'B2', 'Test')
    expect(sent.at(-1)).toBe('B2 NO Must authenticate first')
  })

  it('#37: isolates user-written INBOX items under users/<email>/inbox/ and rejects writes to virtual folders', async () => {
    const mock = createMockS3({
      'incoming/msg-for-alice': 'From: sender@ext.test\r\nTo: alice@example.com\r\nSubject: Real\r\n\r\nHello Alice',
      'incoming/msg-for-bob': 'From: sender@ext.test\r\nTo: bob@example.com\r\nSubject: Private\r\n\r\nHello Bob',
    })

    const imap = new ImapServer({
      bucket: 'test-bucket',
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

    const aliceSession: any = {
      id: 'alice-1',
      state: 'authenticated',
      username: 'alice',
      email: 'alice@example.com',
      buffer: '',
      socket: { remoteAddress: '127.0.0.1', destroyed: false },
    }

    // Alice appends a spoofed email claiming To: bob@example.com into INBOX
    const spoofedPayload = Buffer.from('From: spoof@evil.test\r\nTo: bob@example.com\r\nSubject: Phish\r\n\r\nInjected')
    await imap.completeAppend(aliceSession, {
      tag: 'A1',
      command: 'APPEND',
      args: 'INBOX',
      mailbox: 'INBOX',
      size: spoofedPayload.length,
      chunks: [spoofedPayload],
      collected: spoofedPayload.length,
    })

    // Must be stored under alice's private inbox prefix, NEVER shared incoming/
    const writtenKey = mock.putCalls.find(p => p.body.includes('Injected'))?.key
    expect(writtenKey).toBeDefined()
    expect(writtenKey).toStartWith('users/alice%40example.com/inbox/')
    expect(writtenKey).not.toStartWith('incoming/')

    // Bob selects INBOX: must see only his own message, NEVER Alice's appended spoof
    const bobSession: any = {
      id: 'bob-1',
      state: 'authenticated',
      username: 'bob',
      email: 'bob@example.com',
      buffer: '',
      socket: { remoteAddress: '127.0.0.1', destroyed: false },
    }
    await imap.handleSelect(bobSession, 'B1', 'INBOX')
    const bobMsgs = imap.getMessagesForFolder('bob@example.com', 'INBOX')
    expect(bobMsgs.length).toBe(1)
    expect(bobMsgs[0].subject).toBe('Private')

    // Alice selects INBOX: sees both her incoming/ message AND her private users/alice/inbox/ message
    await imap.handleSelect(aliceSession, 'A2', 'INBOX')
    const aliceMsgs = imap.getMessagesForFolder('alice@example.com', 'INBOX')
    expect(aliceMsgs.length).toBe(2)

    // Virtual folder writes (APPEND, COPY, UID COPY, MOVE, UID MOVE) must be rejected without touching S3
    const putsBefore = mock.putCalls.length
    const deletesBefore = mock.deleteCalls.length

    for (const vFolder of ['ALL MAIL', 'STARRED', 'IMPORTANT']) {
      await imap.handleAppend(aliceSession, 'V1', `"${vFolder}" {5}`)
      expect(sent.at(-1)).toContain('NO [CANNOT]')
      expect(aliceSession.pendingLiteral).toBeUndefined()

      await imap.handleCopy(aliceSession, 'V2', `1 "${vFolder}"`)
      expect(sent.at(-1)).toContain('NO [CANNOT]')

      await imap.handleUidCopy(aliceSession, 'V3', `${aliceMsgs[0].uid} "${vFolder}"`)
      expect(sent.at(-1)).toContain('NO [CANNOT]')

      await imap.handleMove(aliceSession, 'V4', `1 "${vFolder}"`)
      expect(sent.at(-1)).toContain('NO [CANNOT]')

      await imap.handleUidMove(aliceSession, 'V5', `${aliceMsgs[0].uid} "${vFolder}"`)
      expect(sent.at(-1)).toContain('NO [CANNOT]')
    }

    expect(mock.putCalls.length).toBe(putsBefore)
    expect(mock.deleteCalls.length).toBe(deletesBefore)
  })

  it('#41: IMAP blocks plaintext LOGIN by default, tracks STARTTLS securely, and rate-limits failed logins', async () => {
    const imap = new ImapServer({
      bucket: 'test-bucket',
      domain: 'example.com',
      users: { alice: { password: 'secret', email: 'alice@example.com' } },
      maxAuthFailures: 3,
      authBlockMs: 60_000,
    }) as any

    const sent: string[] = []
    imap.send = (_s: unknown, msg: string) => { sent.push(msg) }

    const plainSession: any = {
      id: 'p1',
      state: 'not_authenticated',
      tlsUpgraded: false,
      buffer: '',
      socket: { remoteAddress: '10.0.0.5', destroyed: false },
    }

    // Plaintext LOGIN blocked when allowInsecureAuth is not enabled
    await imap.handleLogin(plainSession, 'L1', 'alice secret')
    expect(sent.at(-1)).toContain('NO [PRIVACYREQUIRED]')
    expect(plainSession.state).toBe('not_authenticated')

    // CAPABILITY advertises LOGINDISABLED on plaintext
    await imap.handleCapability(plainSession, 'C1')
    expect(sent.at(-2)).toContain('LOGINDISABLED')

    // Once TLS is upgraded, rate limiting triggers after 3 failures
    plainSession.tlsUpgraded = true
    await imap.handleLogin(plainSession, 'L2', 'alice wrong1')
    expect(sent.at(-1)).toBe('L2 NO LOGIN failed')
    await imap.handleLogin(plainSession, 'L3', 'unknown wrong2')
    expect(sent.at(-1)).toBe('L3 NO LOGIN failed')
    await imap.handleLogin(plainSession, 'L4', 'alice wrong3')
    expect(sent.at(-1)).toBe('L4 NO LOGIN failed')

    // 4th attempt (even with valid password) is rate-limited
    await imap.handleLogin(plainSession, 'L5', 'alice secret')
    expect(sent.at(-1)).toContain('Too many failed login attempts')
    expect(plainSession.state).toBe('not_authenticated')
  })

  it('#56 & #57: IMAP maintains O(1) UID index, reuses cached bodies, and evaluates RFC 3501 SEARCH criteria', async () => {
    const mock = createMockS3({
      'incoming/m1': 'From: boss@corp.test\r\nTo: alice@example.com\r\nSubject: Q1 Budget\r\n\r\nPlease approve the budget.',
      'incoming/m2': 'From: friend@home.test\r\nTo: alice@example.com\r\nSubject: Dinner\r\n\r\nPizza tonight?',
      'incoming/m3': 'From: alerts@corp.test\r\nTo: alice@example.com\r\nSubject: Urgent Alert\r\n\r\nServer load high!',
    })

    const imap = new ImapServer({
      bucket: 'test-bucket',
      domain: 'example.com',
      users: { alice: { password: 'pw', email: 'alice@example.com' } },
      allowInsecureAuth: true,
    }) as any
    imap.s3 = mock.client

    const sent: string[] = []
    imap.send = (_s: unknown, msg: string) => { sent.push(msg) }

    const session: any = {
      id: 's1',
      state: 'authenticated',
      username: 'alice',
      email: 'alice@example.com',
      buffer: '',
      socket: { remoteAddress: '127.0.0.1', destroyed: false },
    }

    await imap.handleSelect(session, 'S1', 'INBOX')
    const initialGets = mock.getCalls
    // Refreshing unchanged messages should reuse cached raw bodies (0 new message getObject calls)
    await imap.loadMessages(session, true)
    expect(mock.getCalls).toBe(initialGets)

    const msgs = imap.getMessagesForFolder('alice@example.com', 'INBOX')
    expect(msgs.length).toBe(3)
    msgs[0].flags = ['\\Seen']
    msgs[0].date = new Date('2026-01-10T10:00:00Z')
    msgs[1].flags = ['\\Flagged']
    msgs[1].date = new Date('2026-03-15T10:00:00Z')
    msgs[2].flags = ['\\Seen', '\\Flagged', '\\Deleted']
    msgs[2].date = new Date('2026-06-20T10:00:00Z')

    // UNSEEN
    sent.length = 0
    await imap.handleSearch(session, 'Q1', 'UNSEEN')
    expect(sent[0]).toBe('* SEARCH 2')

    // SEEN FLAGGED (implicit AND)
    sent.length = 0
    await imap.handleSearch(session, 'Q2', 'SEEN FLAGGED')
    expect(sent[0]).toBe('* SEARCH 3')

    // FROM + NOT DELETED
    sent.length = 0
    await imap.handleSearch(session, 'Q3', 'FROM "corp.test" NOT DELETED')
    expect(sent[0]).toBe('* SEARCH 1')

    // SUBJECT & BODY
    sent.length = 0
    await imap.handleSearch(session, 'Q4', 'SUBJECT "Dinner"')
    expect(sent[0]).toBe('* SEARCH 2')

    sent.length = 0
    await imap.handleSearch(session, 'Q5', 'BODY "approve the budget"')
    expect(sent[0]).toBe('* SEARCH 1')

    // OR combinator
    sent.length = 0
    await imap.handleSearch(session, 'Q6', 'OR SUBJECT "Dinner" SUBJECT "Alert"')
    expect(sent[0]).toBe('* SEARCH 2 3')

    // Date criteria: SINCE / BEFORE / ON
    sent.length = 0
    await imap.handleSearch(session, 'Q7', 'SINCE 01-Mar-2026 BEFORE 01-Jun-2026')
    expect(sent[0]).toBe('* SEARCH 2')

    sent.length = 0
    await imap.handleSearch(session, 'Q8', 'ON 20-Jun-2026')
    expect(sent[0]).toBe('* SEARCH 3')

    // UID SEARCH returns UIDs, not sequence numbers
    sent.length = 0
    await imap.handleUidSearch(session, 'Q9', 'FLAGGED')
    expect(sent[0]).toBe(`* SEARCH ${msgs[1].uid} ${msgs[2].uid}`)

    // Size criteria
    sent.length = 0
    await imap.handleSearch(session, 'Q10', `LARGER 10 SMALLER 10000`)
    expect(sent[0]).toBe('* SEARCH 1 2 3')
  })

  it('#40, #41, #42: SMTP blocks bare LF/CR smuggling, sanitizes EHLO, enforces maxConnections & auth rate limits, and joins DATA chunks cleanly', async () => {
    const port = 12787
    const server = new SmtpServer({
      port,
      host: '127.0.0.1',
      domain: 'smtp.wave2.test',
      users: { alice: { password: 'pw', email: 'alice@smtp.wave2.test' } },
      allowInsecureAuth: true,
      maxConnections: 2,
      maxAuthFailures: 3,
      authBlockMs: 60_000,
    })

    const sentRawMessages: string[] = []
    ;(server as any).ses = {
      async sendRawEmail(params: { rawMessage: string }) {
        sentRawMessages.push(params.rawMessage)
        return { MessageId: 'msg-w2-1' }
      },
    }

    await server.start()
    await new Promise(resolve => setTimeout(resolve, 60))

    const open = () => new Promise<net.Socket>((resolve, reject) => {
      const s = net.createConnection({ port, host: '127.0.0.1' }, () => resolve(s))
      s.on('error', reject)
    })

    const readUntil = (socket: net.Socket, predicate: (buf: string) => boolean, timeoutMs = 1500) =>
      new Promise<string>((resolve, reject) => {
        let buf = ''
        const timer = setTimeout(() => {
          socket.removeListener('data', onData)
          reject(new Error(`Timed out waiting for response; got: ${JSON.stringify(buf)}`))
        }, timeoutMs)
        const onData = (chunk: Buffer) => {
          buf += chunk.toString()
          if (predicate(buf)) {
            clearTimeout(timer)
            socket.removeListener('data', onData)
            resolve(buf)
          }
        }
        socket.on('data', onData)
      })

    try {
      // 1. maxConnections enforcement (2 allowed, 3rd gets 421)
      const s1 = await open()
      await readUntil(s1, b => b.includes('220 '))
      const s2 = await open()
      await readUntil(s2, b => b.includes('220 '))
      const s3 = await open()
      const thirdResp = await readUntil(s3, b => b.includes('\r\n'))
      expect(thirdResp).toContain('421 Too many connections')
      s3.destroy()
      s2.destroy()

      // 2. EHLO sanitization strips control chars
      s1.write('EHLO client\x07\x1B.test\r\n')
      const ehloResp = await readUntil(s1, b => b.includes('250 OK\r\n'))
      expect(ehloResp).toContain('250-smtp.wave2.test Hello client.test\r\n')

      // 3. Authenticate and send normal multi-line DATA (tests chunked array join + dot-unstuffing)
      const creds = Buffer.from('\0alice\0pw').toString('base64')
      s1.write(`AUTH PLAIN ${creds}\r\n`)
      expect(await readUntil(s1, b => b.includes('\r\n'))).toContain('235')

      s1.write('MAIL FROM:<alice@smtp.wave2.test>\r\n')
      expect(await readUntil(s1, b => b.includes('\r\n'))).toContain('250')

      s1.write('RCPT TO:<bob@external.test>\r\n')
      expect(await readUntil(s1, b => b.includes('\r\n'))).toContain('250')

      s1.write('DATA\r\n')
      expect(await readUntil(s1, b => b.includes('\r\n'))).toContain('354')

      s1.write('From: alice@smtp.wave2.test\r\nSubject: Test\r\n\r\nLine 1\r\n..Dot stuffed\r\n.\r\n')
      expect(await readUntil(s1, b => b.includes('\r\n'))).toContain('250 OK Message accepted')
      expect(sentRawMessages[0]).toBe('From: alice@smtp.wave2.test\r\nSubject: Test\r\n\r\nLine 1\r\n.Dot stuffed\r\n')

      // 4. Bare LF smuggling inside DATA must be rejected with 554
      s1.write('MAIL FROM:<alice@smtp.wave2.test>\r\n')
      await readUntil(s1, b => b.includes('\r\n'))
      s1.write('RCPT TO:<bob@external.test>\r\n')
      await readUntil(s1, b => b.includes('\r\n'))
      s1.write('DATA\r\n')
      await readUntil(s1, b => b.includes('\r\n'))
      s1.write('Subject: Smuggle\r\n\r\nhi\n.\nMAIL FROM:<evil@x.test>\r\n')
      const smuggleResp = await readUntil(s1, b => b.includes('\r\n'))
      expect(smuggleResp).toContain('554 5.5.0 Bare CR or LF not allowed')
      s1.destroy()

      // 5. Failed-auth rate limiting per IP
      const s4 = await open()
      await readUntil(s4, b => b.includes('220 '))
      const badCreds = Buffer.from('\0alice\0wrong').toString('base64')
      for (let i = 0; i < 3; i++) {
        s4.write(`AUTH PLAIN ${badCreds}\r\n`)
        expect(await readUntil(s4, b => b.includes('\r\n'))).toContain('535')
      }
      // 4th attempt is temporarily locked out even with valid credentials
      s4.write(`AUTH PLAIN ${creds}\r\n`)
      expect(await readUntil(s4, b => b.includes('\r\n'))).toContain('454 4.7.0 Too many authentication failures')
      s4.destroy()
    }
    finally {
      await server.stop()
    }
  })
})
