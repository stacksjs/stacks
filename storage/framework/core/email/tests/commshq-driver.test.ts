import { describe, expect, test } from 'bun:test'
import { listen, off } from '@stacksjs/events'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'
import { join } from 'node:path'
import { commsHqSuppressed, commsHqSuppressionType, CommsHqDriver, provisionCommsHqSignupForm, resolveDefaultMailDriver, upsertCommsHqContact } from '../src/drivers/commshq'

describe('which mailer an app sends with', () => {
  test('an app that named a mailer keeps it, connected or not', () => {
    expect(resolveDefaultMailDriver({ configured: 'smtp', explicit: true, commshqKey: 'key', environment: 'production' })).toBe('smtp')
    expect(resolveDefaultMailDriver({ configured: 'log', explicit: true, commshqKey: 'key', environment: 'production' })).toBe('log')
  })

  test('a connected app sends through CommsHQ where mail really goes out', () => {
    expect(resolveDefaultMailDriver({ configured: 'log', explicit: false, commshqKey: 'key', environment: 'production' })).toBe('commshq')
    expect(resolveDefaultMailDriver({ configured: 'log', explicit: false, commshqKey: 'key', environment: 'staging' })).toBe('commshq')
  })

  test('a connected app that turned its mail off keeps its own mailer', () => {
    expect(resolveDefaultMailDriver({ configured: 'smtp', explicit: false, commshqKey: 'key', commshqMail: false, environment: 'production' })).toBe('smtp')
    expect(resolveDefaultMailDriver({ configured: 'smtp', explicit: false, commshqKey: 'key', commshqMail: true, environment: 'production' })).toBe('commshq')
  })

  test('a key in a developer\'s .env does not send real mail', () => {
    expect(resolveDefaultMailDriver({ configured: 'log', explicit: false, commshqKey: 'key', environment: 'local' })).toBe('log')
    expect(resolveDefaultMailDriver({ configured: 'log', explicit: false, commshqKey: 'key' })).toBe('log')
  })

  test('a test run captures its mail, whatever the app or .env names', () => {
    for (const environment of ['test', 'testing']) {
      expect(resolveDefaultMailDriver({ explicit: false, environment })).toBe('capture')
      expect(resolveDefaultMailDriver({ configured: 'smtp', explicit: true, commshqKey: 'key', environment })).toBe('capture')
    }
    expect(resolveDefaultMailDriver({ configured: 'smtp', explicit: true, environment: 'test', testMail: 'configured' })).toBe('smtp')
    expect(resolveDefaultMailDriver({ explicit: false, environment: 'test', testMail: 'configured' })).toBe('ses')
  })

  test('an app that is not connected is as it was', () => {
    expect(resolveDefaultMailDriver({ configured: 'log', explicit: false, environment: 'production' })).toBe('log')
    expect(resolveDefaultMailDriver({ explicit: false, environment: 'production' })).toBe('ses')
  })
})

describe('what is posted to CommsHQ', () => {
  const driver = new CommsHqDriver()

  test('the message, with its addresses as lists, a name kept beside its address', () => {
    const body = driver.body({
      from: { name: 'Votescape', address: 'noreply@votescape.org' },
      to: [{ name: 'Reader', address: 'reader@example.com' }],
      cc: 'copy@example.com',
      replyTo: 'hello@votescape.org',
      subject: 'Results',
      text: 'plain',
      idempotencyKey: 'welcome:1',
      headers: { 'X-Campaign': 'launch' },
    }, '<p>html</p>')

    expect(body).toEqual({
      from: { name: 'Votescape', address: 'noreply@votescape.org' },
      to: ['Reader <reader@example.com>'],
      cc: ['copy@example.com'],
      replyTo: ['hello@votescape.org'],
      subject: 'Results',
      html: '<p>html</p>',
      text: 'plain',
      headers: { 'X-Campaign': 'launch' },
      idempotencyKey: 'welcome:1',
    })
  })

  test('nothing empty is sent', () => {
    const body = driver.body({ from: { name: 'A', address: 'a@example.com' }, to: 'b@example.com', subject: 'Hi', text: 'x' }, undefined)
    expect(Object.keys(body).sort()).toEqual(['from', 'subject', 'text', 'to'])
  })

  test('serializes attachments as base64 with contentType and optional contentId/cid', () => {
    const binary = new Uint8Array([0x89, 0x50, 0x4E, 0x47])
    const body = driver.body({
      from: { name: 'Billing', address: 'billing@example.com' },
      to: 'customer@example.com',
      subject: 'Invoice #42',
      text: 'See attached.',
      attachments: [
        {
          filename: 'invoice.txt',
          content: 'Hello Invoice',
          contentType: 'text/plain',
        },
        {
          filename: 'logo.png',
          content: binary,
          contentType: 'image/png',
          contentId: 'logo-cid',
        } as any,
        {
          filename: 'preencoded.bin',
          content: 'AQID',
          encoding: 'base64',
          cid: 'inline-bin',
        } as any,
        {
          filename: 'hex.dat',
          content: '6869',
          encoding: 'hex',
        },
      ],
    }, '<p>See attached <img src="cid:logo-cid" /></p>')

    expect(body.attachments).toEqual([
      {
        filename: 'invoice.txt',
        content: Buffer.from('Hello Invoice', 'utf-8').toString('base64'),
        contentType: 'text/plain',
      },
      {
        filename: 'logo.png',
        content: Buffer.from(binary).toString('base64'),
        contentType: 'image/png',
        contentId: 'logo-cid',
      },
      {
        filename: 'preencoded.bin',
        content: 'AQID',
        contentType: 'application/octet-stream',
        contentId: 'inline-bin',
      },
      {
        filename: 'hex.dat',
        content: Buffer.from('hi', 'utf-8').toString('base64'),
        contentType: 'application/octet-stream',
      },
    ])
  })

  test('send() transmits attachments cleanly without throwing', async () => {
    const prevKey = process.env.COMMSHQ_KEY
    const prevUrl = process.env.COMMSHQ_URL
    const prevFetch = globalThis.fetch
    let capturedBody: Record<string, any> | undefined

    process.env.COMMSHQ_KEY = 'chq_test_attachments_key'
    process.env.COMMSHQ_URL = 'https://commshq.test'
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}'))
      return new Response(JSON.stringify({ id: 'msg_att_1' }), { status: 200 })
    }) as unknown as typeof fetch

    try {
      const result = await driver.send({
        from: { name: 'App', address: 'noreply@example.com' },
        to: 'user@example.com',
        subject: 'Report',
        text: 'Attached report',
        attachments: [
          {
            filename: 'report.csv',
            content: 'a,b\n1,2\n',
            contentType: 'text/csv',
          },
        ],
      })

      expect(result.success).toBe(true)
      expect(result.messageId).toBe('msg_att_1')
      expect(capturedBody?.attachments).toEqual([
        {
          filename: 'report.csv',
          content: Buffer.from('a,b\n1,2\n', 'utf-8').toString('base64'),
          contentType: 'text/csv',
        },
      ])
    }
    finally {
      globalThis.fetch = prevFetch
      if (prevKey === undefined)
        delete process.env.COMMSHQ_KEY
      else
        process.env.COMMSHQ_KEY = prevKey
      if (prevUrl === undefined)
        delete process.env.COMMSHQ_URL
      else
        process.env.COMMSHQ_URL = prevUrl
    }
  })
})

describe('CommsHQ contacts and signup-form helpers', () => {
  test('upserts a contact and provisions a hosted signup form with the send key', async () => {
    const calls: Array<{ url: string, init?: RequestInit }> = []
    const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push({ url, init })
      if (url.endsWith('/api/v1/app/contacts'))
        return new Response(JSON.stringify({ id: 'c_1', email: 'chris@stacksjs.com', created: true, audience: true }), { status: 201 })
      return new Response(JSON.stringify({ data: { id: 'f_1', submitUrl: 'https://commshq.test/forms/f_1/submit', audienceId: 'aud_1' } }), { status: 200 })
    }

    const contact = await upsertCommsHqContact(
      { email: 'chris@stacksjs.com', firstName: 'Chris', audience: 'aud_1', properties: { plan: 'pro' } },
      { url: 'https://commshq.test/', key: 'chq_send_123', fetch: fakeFetch },
    )
    expect(contact).toEqual({ ok: true, status: 201, data: { id: 'c_1', email: 'chris@stacksjs.com', created: true, audience: true } })
    expect(calls[0]!.url).toBe('https://commshq.test/api/v1/app/contacts')
    expect(new Headers(calls[0]!.init?.headers).get('authorization')).toBe('Bearer chq_send_123')

    const form = await provisionCommsHqSignupForm(
      { origin: 'https://stacksjs.com', listName: 'Stacks Newsletter' },
      { url: 'https://commshq.test', key: 'chq_send_123', fetch: fakeFetch },
    )
    expect(form).toEqual({ ok: true, status: 200, data: { id: 'f_1', submitUrl: 'https://commshq.test/forms/f_1/submit', audienceId: 'aud_1' } })
    expect(calls[1]!.url).toBe('https://commshq.test/api/v1/app/signup-form')
  })

  test('returns a typed error when key is missing or CommsHQ refuses the request', async () => {
    const missing = await upsertCommsHqContact({ email: 'a@example.com' }, { key: '' })
    expect(missing.ok).toBe(false)

    const refused = await provisionCommsHqSignupForm(
      { origin: 'http://insecure.example' },
      {
        url: 'https://commshq.test',
        key: 'chq_send_123',
        fetch: async () => new Response(JSON.stringify({ error: 'origin must be https' }), { status: 422 }),
      },
    )
    expect(refused).toEqual({ ok: false, status: 422, error: 'origin must be https' })
  })
})

describe('recipients CommsHQ refused (#3660)', () => {
  test('records the To recipients when the legacy 422 says all of them are suppressed', async () => {
    await withDisposableDatabase('sqlite', async (database) => {
      const result = await runIsolated(join(import.meta.dir, 'fixtures/commshq-legacy-suppression.ts'), {
        env: { ...database.env, APP_ENV: 'test', COMMSHQ_KEY: 'chq_test_suppressed_key' },
        envFile: false,
        preload: [],
      })
      assertIsolatedOk(result, 'CommsHQ legacy suppressions recorded')
    })
  }, 20_000)

  test('reads addresses and { address, reason } entries, ignoring anything else', () => {
    expect(commsHqSuppressed(['a@example.com', { address: 'b@example.com', reason: 'complaint' }, 42, { address: 'nope' }, null])).toEqual([
      { address: 'a@example.com' },
      { address: 'b@example.com', reason: 'complaint' },
    ])
    expect(commsHqSuppressed(undefined)).toEqual([])
    expect(commsHqSuppressed('a@example.com')).toEqual([])
  })

  test('keeps the reason as the suppression type when the framework knows it', () => {
    expect(commsHqSuppressionType('bounce')).toBe('bounce')
    expect(commsHqSuppressionType('complaint')).toBe('complaint')
    expect(commsHqSuppressionType('unsubscribe')).toBe('unsubscribe')
    expect(commsHqSuppressionType('spam-trap')).toBe('manual')
    expect(commsHqSuppressionType(undefined)).toBe('manual')
  })

  test('send() reports them on the result and announces each one', async () => {
    const prevKey = process.env.COMMSHQ_KEY
    const prevFetch = globalThis.fetch
    process.env.COMMSHQ_KEY = 'chq_test_suppressed_key'
    globalThis.fetch = (async () => new Response(JSON.stringify({
      id: 'msg_sup_1',
      suppressed: ['gone@example.com', { address: 'spam@example.com', reason: 'complaint' }],
    }), { status: 200 })) as unknown as typeof fetch

    const suppressed: Array<{ email: string, provider: string, reason?: string }> = []
    const complaints: string[] = []
    const onSuppressed = (payload: any) => { suppressed.push({ email: payload.email, provider: payload.provider, ...(payload.reason ? { reason: payload.reason } : {}) }) }
    const onComplaint = (payload: any) => { complaints.push(payload.email) }
    listen('email:suppressed' as never, onSuppressed as never)
    listen('email:complaint' as never, onComplaint as never)
    try {
      const result = await new CommsHqDriver().send({
        from: { name: 'App', address: 'noreply@example.com' },
        to: ['ok@example.com', 'gone@example.com', 'spam@example.com'],
        subject: 'Hello',
        text: 'Body',
      })
      expect(result.success).toBe(true)
      expect(result.messageId).toBe('msg_sup_1')
      expect(result.suppressed).toEqual([
        { address: 'gone@example.com' },
        { address: 'spam@example.com', reason: 'complaint' },
      ])
      expect(result.metadata?.suppressed).toEqual(['gone@example.com', 'spam@example.com'])
      expect(suppressed).toEqual([
        { email: 'gone@example.com', provider: 'commshq' },
        { email: 'spam@example.com', provider: 'commshq', reason: 'complaint' },
      ])
      expect(complaints).toEqual(['spam@example.com'])
    }
    finally {
      off('email:suppressed' as never, onSuppressed as never)
      off('email:complaint' as never, onComplaint as never)
      globalThis.fetch = prevFetch
      if (prevKey === undefined)
        delete process.env.COMMSHQ_KEY
      else
        process.env.COMMSHQ_KEY = prevKey
    }
  })

  test('keeps reported recipients on an all-suppressed failure', async () => {
    const previousKey = process.env.COMMSHQ_KEY
    const previousFetch = globalThis.fetch
    process.env.COMMSHQ_KEY = 'chq_test_suppressed_key'
    const suppressed = [{ address: 'unsubscribed@example.com', reason: 'unsubscribe' }]
    globalThis.fetch = (async () => Response.json({ error: 'Every recipient in to is suppressed', suppressed }, { status: 422 })) as typeof fetch

    const events: unknown[] = []
    const onSuppressed = async (event: unknown) => {
      await Promise.resolve()
      events.push(event)
    }
    listen('mail:suppressed', onSuppressed)
    try {
      const result = await new CommsHqDriver().send({
        from: { name: 'App', address: 'noreply@example.com' },
        to: 'unsubscribed@example.com',
        subject: 'Hello',
        text: 'Body',
      })
      expect(result.success).toBe(false)
      expect(result.suppressed).toEqual(suppressed)
      expect(result.metadata?.suppressed).toEqual(['unsubscribed@example.com'])
      expect(events).toEqual([{ address: 'unsubscribed@example.com', type: 'unsubscribe', provider: 'commshq' }])
    }
    finally {
      off('mail:suppressed', onSuppressed)
      globalThis.fetch = previousFetch
      if (previousKey === undefined)
        delete process.env.COMMSHQ_KEY
      else
        process.env.COMMSHQ_KEY = previousKey
    }
  })
})
