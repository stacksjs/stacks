import { describe, expect, it } from 'bun:test'
import {
  FailoverEmailDriver,
  Mail,
  PostShibaDriver,
  sendPostShibaBulk,
  verifyShieldShibaToken,
  lookupPostShibaRecipient,
} from '../src'

describe('PostShibaDriver', () => {
  it('registers postshiba as a built-in Mail driver', () => {
    const m = new Mail({ defaultDriver: 'postshiba' })
    expect(m.getDriver('postshiba')).toBeInstanceOf(PostShibaDriver)
  })

  it('serializes REST payload with headers, pool/ip, unique_args, attachments, and hosted template', () => {
    const driver = new PostShibaDriver({
      apiKey: 'ps_live_test',
      tenant: 'acme',
      ipPool: 'transactional_eu',
    })
    const body = driver.body({
      from: { name: 'Comms', address: 'hello@mail.example.com' },
      to: ['ada@example.com'],
      cc: ['grace@example.com'],
      replyTo: 'support@mail.example.com',
      subject: 'Your receipt',
      uniqueArgs: { campaign_id: 'cmp_1', account: 'acct_9' },
      postshibaTemplate: { id: 'welcome', variables: { name: 'Ada' } },
      attachments: [{ filename: 'note.txt', contentType: 'text/plain', content: Buffer.from('hi') }],
    }, '<p>ignored because template</p>', 'ignored')

    expect(body.from).toBe('Comms <hello@mail.example.com>')
    expect(body.to).toEqual(['ada@example.com'])
    expect(body.cc).toEqual(['grace@example.com'])
    expect(body.reply_to).toBe('support@mail.example.com')
    expect(body.tenant).toBe('acme')
    expect(body.headers?.['X-Capsule-Pool']).toBe('transactional_eu')
    expect(body.unique_args).toEqual({ campaign_id: 'cmp_1', account: 'acct_9' })
    expect(body.template).toEqual({ id: 'welcome', variables: { name: 'Ada' } })
    expect(body.html).toBeUndefined()
    expect(body.text).toBeUndefined()
    expect(body.attachments?.[0]?.content).toBe(Buffer.from('hi').toString('base64'))
  })

  it('sends via POST /api/v1/emails with X-Capsule-Cluster-Id and returns messageId', async () => {
    const calls: Array<{ url: string, init?: RequestInit }> = []
    const driver = new PostShibaDriver({
      apiKey: 'ps_test_key',
      url: 'https://app.postshiba.test',
      clusterId: 'ClUsTr1',
      fetch: async (url, init) => {
        calls.push({ url, init })
        return new Response(JSON.stringify({
          queued: true,
          message_id: 'msg_123@postshiba.test',
          suppressed: [],
        }), { status: 201, headers: { 'content-type': 'application/json' } })
      },
    })

    const res = await driver.send({
      from: { address: 'hello@mail.example.com' },
      to: 'ada@example.com',
      subject: 'Hello',
      text: 'Hi Ada',
    })

    expect(res.success).toBe(true)
    expect(res.messageId).toBe('msg_123@postshiba.test')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://app.postshiba.test/api/v1/emails')
    const headers = calls[0]!.init?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer ps_test_key')
    expect(headers['X-Capsule-Cluster-Id']).toBe('ClUsTr1')
  })

  it('uses /teams/:team/clusters/:cluster/sends when sandbox or idempotencyKey is set with teamId+clusterId', async () => {
    let seenUrl = ''
    let seenKey = ''
    const driver = new PostShibaDriver({
      apiKey: 'ps_test_key',
      url: 'https://app.postshiba.test',
      teamId: 'Tm1',
      clusterId: 'Cl1',
      fetch: async (url, init) => {
        seenUrl = url
        seenKey = (init?.headers as Record<string, string>)['Idempotency-Key'] ?? ''
        return new Response(JSON.stringify({ queued: false, message_id: 'sandbox_1' }), { status: 200 })
      },
    })

    const res = await driver.send({
      from: { address: 'hello@mail.example.com' },
      to: 'ada@example.com',
      subject: 'Dry run',
      text: 'Testing',
      sandbox: true,
      idempotencyKey: 'idem-001',
    })

    expect(res.success).toBe(true)
    expect(seenUrl).toBe('https://app.postshiba.test/api/v1/teams/Tm1/clusters/Cl1/sends')
    expect(seenKey).toBe('idem-001')
  })

  it('never retries 429 throttled responses', async () => {
    let attempts = 0
    const driver = new PostShibaDriver({
      apiKey: 'ps_test_key',
      url: 'https://app.postshiba.test',
      maxRetries: 3,
      retryTimeout: 1,
      fetch: async () => {
        attempts++
        return new Response(JSON.stringify({ error: 'throttled', message: 'Hourly cap reached', retryable: true }), { status: 429 })
      },
    })

    const res = await driver.send({
      from: { address: 'hello@mail.example.com' },
      to: 'ada@example.com',
      subject: 'Cap test',
      text: 'Hi',
    })

    expect(res.success).toBe(false)
    expect(attempts).toBe(1)
  })

  it('retries 503 inject_unavailable and composes inside FailoverEmailDriver', async () => {
    let firstAttempts = 0
    const failingPrimary = new PostShibaDriver({
      apiKey: 'ps_1',
      url: 'https://primary.test',
      maxRetries: 1,
      retryTimeout: 1,
      fetch: async () => {
        firstAttempts++
        return new Response(JSON.stringify({ error: 'inject_unavailable', retryable: true }), { status: 503 })
      },
    })
    const backup = new PostShibaDriver({
      apiKey: 'ps_2',
      url: 'https://backup.test',
      fetch: async () => new Response(JSON.stringify({ queued: true, message_id: 'backup_ok' }), { status: 201 }),
    })

    const failover = new FailoverEmailDriver([failingPrimary, backup])
    const res = await failover.send({
      from: { address: 'hello@mail.example.com' },
      to: 'ada@example.com',
      subject: 'Failover',
      text: 'Hi',
    })

    expect(firstAttempts).toBe(2)
    expect(res.success).toBe(true)
    expect(res.messageId).toBe('backup_ok')
  })

  it('supports bulk send, ShieldShiba verify, and recipient lookup helpers', async () => {
    const bulk = await sendPostShibaBulk({
      subject: 'Hi {{ name }}',
      text: 'Welcome {{ name }}',
      reference: 'batch-1',
      messages: [{ to: 'ada@example.com', name: 'Ada', variables: { name: 'Ada' } }],
    }, {
      apiKey: 'ps_key',
      url: 'https://app.postshiba.test',
      fetch: async () => new Response(JSON.stringify({ id: 'bLk1', status: 'accepted', total_messages: 1, released_count: 0, failed_count: 0 }), { status: 202 }),
    })
    expect(bulk.ok).toBe(true)
    if (bulk.ok) expect(bulk.data.id).toBe('bLk1')

    const shield = await verifyShieldShibaToken({
      secret: 'ss_sk_test',
      token: 'tok_123',
      email: 'ada@example.com',
    }, {
      url: 'https://app.postshiba.test',
      fetch: async () => new Response(JSON.stringify({ success: true, verdict: 'good_boy', reasons: [] }), { status: 200 }),
    })
    expect(shield.ok).toBe(true)
    if (shield.ok) expect(shield.data.success).toBe(true)

    const lookup = await lookupPostShibaRecipient('Tm1', 'ada@example.com', {
      apiKey: 'ps_support',
      url: 'https://app.postshiba.test',
      fetch: async () => new Response(JSON.stringify({ email: 'ada@example.com', can_receive: true, suppressions: [], sends: [] }), { status: 200 }),
    })
    expect(lookup.ok).toBe(true)
  })
})
