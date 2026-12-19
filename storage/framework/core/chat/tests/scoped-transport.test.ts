import { describe, expect, it } from 'bun:test'
import { DiscordDriver, configure as configureDiscord } from '../src/drivers/discord'
import { SlackDriver, configure as configureSlack } from '../src/drivers/slack'
import { MetaMessagingClient } from '../src/meta'

function transport(handler: (url: string, init: RequestInit) => Response | Promise<Response>): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(String(input), init ?? {}))) as typeof fetch
}

describe('scoped chat transport', () => {
  it('keeps Slack and Discord constructor credentials isolated from each other and the facade', async () => {
    for (const [Driver, configure, url, receipt] of [
      [SlackDriver, configureSlack, 'https://slack.com/api/chat.postMessage', { ok: true, ts: 'receipt' }],
      [DiscordDriver, configureDiscord, 'https://discord.com/api/v10/channels/123/messages', { id: 'receipt' }],
    ] as const) {
      const sent: string[] = []
      const fetcher = transport((actual, init) => {
        expect(actual).toBe(url)
        sent.push(new Headers(init.headers).get('authorization')!)
        return Response.json(receipt)
      })
      configure({ webhookUrl: undefined, botToken: 'global-app-token' })
      const tenantA = new Driver({ botToken: 'tenant-a' }, { fetch: fetcher })
      const tenantB = new Driver({ botToken: 'tenant-b' }, { fetch: fetcher })
      const global = new Driver(undefined, { fetch: fetcher })
      for (const instance of [tenantA, tenantB, tenantA, global]) {
        const result = await instance.send({ to: '123', content: 'hello' })
        expect(result.success).toBe(true)
        expect(result.messageId).toBe('receipt')
        expect(result.data?.outcome).toBe('accepted')
      }
      expect(sent.map(value => value.split(' ')[1])).toEqual(['tenant-a', 'tenant-b', 'tenant-a', 'global-app-token'])
      configure({ webhookUrl: undefined, botToken: undefined })
    }
  })

  it('does not repeat a send after a 503, lost acknowledgement or malformed success body', async () => {
    for (const response of [() => new Response(null, { status: 503 }), () => { throw new Error('socket lost') }, () => new Response('{')]) {
      for (const Driver of [SlackDriver, DiscordDriver]) {
        let calls = 0
        const driver = new Driver({ botToken: 'scoped', maxRetries: 3, retryTimeout: 0 }, { fetch: transport(() => { calls++; return response() }) })
        const result = await driver.send({ to: '123', content: 'hello' })
        expect(result.success).toBe(false)
        expect(result.data?.outcome).toBe('unknown')
        expect(calls).toBe(1)
      }
    }
  })

  it('retries only an explicit 429 rejection, then keeps the receipt', async () => {
    let calls = 0
    const driver = new SlackDriver({ botToken: 'scoped', maxRetries: 2, retryTimeout: 0 }, { fetch: transport(() => ++calls === 1
      ? new Response(null, { status: 429, headers: { 'retry-after': '0' } }) : Response.json({ ok: true, ts: 'after-rate-limit' })) })
    expect((await driver.send({ to: '123', content: 'hello' })).messageId).toBe('after-rate-limit')
    expect(calls).toBe(2)
  })

  it('runs captured delivery callbacks on the original message instance', async () => {
    class Message {
      [key: string]: unknown
      to = '123'
      content = 'hello'
      handled = false
      sent = false
      failed = false
      handle() { this.handled = true }
      onSuccess() { this.sent = true }
      onError() { this.failed = true }
    }
    const message = new Message()
    const driver = new SlackDriver({ botToken: 'scoped' }, { fetch: transport(() => Response.json({ ok: true, ts: 'accepted' })) })
    const sending = driver.send(message)
    message.onSuccess = () => { throw new Error('replaced callback') }
    expect((await sending).success).toBe(true)
    expect(message.handled).toBe(true)
    expect(message.sent).toBe(true)

    const rejected = new Message()
    const failing = new SlackDriver({ botToken: 'scoped' }, { fetch: transport(() => Response.json({ ok: false, error: 'channel_not_found' })) })
    expect((await failing.send(rejected)).success).toBe(false)
    expect(rejected.failed).toBe(true)
  })

  it('retains provider acceptance and receipt when application callbacks fail', async () => {
    const driver = new SlackDriver({ botToken: 'scoped' }, { fetch: transport(() => Response.json({ ok: true, ts: 'accepted-before-callback' })) })
    const result = await driver.send({ to: '123', content: 'hi', onSuccess: () => { throw new Error('application callback failed') }, onError: () => { throw new Error('error callback failed') } })
    expect(result.success).toBe(false)
    expect(result.messageId).toBe('accepted-before-callback')
    expect(result.data?.outcome).toBe('accepted')
  })

  it('sends Discord bot attachments as multipart data and preserves mention policy', async () => {
    const driver = new DiscordDriver({ botToken: 'scoped' }, { fetch: transport(async (url, init) => {
      const request = new Request(url, init)
      expect(request.url).toBe('https://discord.com/api/v10/channels/123/messages')
      expect(request.headers.get('authorization')).toBe('Bot scoped')
      expect(request.headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/)
      const body = await request.formData()
      expect(JSON.parse(String(body.get('payload_json')))).toEqual({
        content: 'Private case image @everyone',
        allowed_mentions: { parse: [] },
        attachments: [{ id: 0, filename: 'case.png' }, { id: 1, filename: 'context.txt' }],
      })
      const image = body.get('files[0]') as File
      expect([image.name, image.type]).toEqual(['case.png', 'image/png'])
      expect([...new Uint8Array(await image.arrayBuffer())]).toEqual([137, 80, 78, 71])
      expect(await (body.get('files[1]') as File).text()).toBe('case context')
      return Response.json({ id: 'media-receipt' })
    }) })
    const result = await driver.send({
      to: '123',
      content: 'Private case image @everyone',
      data: { allowedMentions: { parse: [] } },
      attachments: [
        { filename: 'case.png', contentType: 'image/png', content: new Uint8Array([137, 80, 78, 71]) },
        { filename: 'context.txt', contentType: 'text/plain', content: 'case context' },
      ],
    })
    expect(result).toMatchObject({ success: true, messageId: 'media-receipt', data: { outcome: 'accepted' } })
  })

  it('allows Discord webhooks to send a file without message text', async () => {
    const driver = new DiscordDriver({ webhookUrl: 'https://discord.com/api/webhooks/123/secret' }, { fetch: transport(async (url, init) => {
      const request = new Request(url, init)
      expect(new URL(url).searchParams.get('wait')).toBe('true')
      expect(request.headers.has('authorization')).toBe(false)
      const body = await request.formData()
      expect(JSON.parse(String(body.get('payload_json')))).toMatchObject({
        username: 'Support',
        attachments: [{ id: 0, filename: 'case.png' }],
      })
      expect(await (body.get('files[0]') as File).arrayBuffer()).toEqual(new Uint8Array([1, 2, 3]).buffer)
      return Response.json({ id: 'file-only-receipt' })
    }) })
    const result = await driver.send({
      from: { name: 'Support' },
      attachments: [{ filename: 'case.png', contentType: 'image/png', content: new Uint8Array([1, 2, 3]) }],
    })
    expect(result).toMatchObject({ success: true, messageId: 'file-only-receipt', data: { outcome: 'accepted' } })
  })

  it('requests Discord webhook acknowledgement and rejects oversized text before transport', async () => {
    let calls = 0
    const driver = new DiscordDriver({ webhookUrl: 'https://discord.com/api/webhooks/123/secret' }, { fetch: transport((url) => {
      calls++
      expect(new URL(url).searchParams.get('wait')).toBe('true')
      return Response.json({ id: 'discord-receipt' })
    }) })
    expect((await driver.send({ content: 'hi' })).messageId).toBe('discord-receipt')
    const rejected = await driver.send({ content: 'x'.repeat(2001) })
    expect(rejected.data?.outcome).toBe('rejected')
    expect(calls).toBe(1)
  })
})

describe('native Meta text protocol', () => {
  it('sends Facebook and Instagram replies with scoped authorization and receipt IDs', async () => {
    for (const provider of ['messenger', 'instagram', 'instagram-facebook'] as const) {
      const client = new MetaMessagingClient({ provider, accountId: '456', apiVersion: 'v27.0', accessToken: `token-${provider}` }, { fetch: transport((url, init) => {
        const expectedHost = provider === 'instagram' ? 'graph.instagram.com' : 'graph.facebook.com'
        expect(new URL(url).hostname).toBe(expectedHost)
        expect(new Headers(init.headers).get('authorization')).toBe(`Bearer token-${provider}`)
        if (init.method !== 'POST')
          return Response.json({ id: '456', name: 'Support' })
        expect(new URL(url).pathname).toBe('/v27.0/456/messages')
        expect(JSON.parse(String(init.body))).toEqual({ recipient: { id: '789' }, message: { text: 'hello' }, ...(provider === 'messenger' ? { messaging_type: 'RESPONSE' } : {}) })
        return Response.json({ recipient_id: '789', message_id: 'meta-receipt' })
      }) })
      expect(await client.identity()).toEqual({ id: '456', name: 'Support' })
      expect(await client.sendText('789', 'hello')).toMatchObject({ outcome: 'accepted', messageId: 'meta-receipt' })
    }
  })

  it('preserves ambiguous outcomes and never invents a message receipt', async () => {
    for (const response of [() => new Response(null, { status: 503 }), () => Response.json({}), () => { throw new Error('timeout') }]) {
      let calls = 0
      const client = new MetaMessagingClient({ provider: 'messenger', accountId: '456', apiVersion: 'v27.0', accessToken: 'token' }, { fetch: transport(() => { calls++; return response() }) })
      expect((await client.sendText('789', 'hello')).outcome).toBe('unknown')
      expect(calls).toBe(1)
    }
  })
})

it('keeps the original destination and body when a rate-limited message object is reused', async () => {
  for (const Driver of [SlackDriver, DiscordDriver]) {
    const posts: string[] = []
    const driver = new Driver({ botToken: 'scoped', maxRetries: 2, retryTimeout: 0 }, { fetch: transport((url, init) => {
      posts.push(url + String(init.body))
      return posts.length === 1 ? new Response(null, { status: 429 }) : Response.json({ ok: true, ts: 'a', id: 'b' })
    }) })
    const message = { to: '123', content: 'original' }
    const sending = driver.send(message)
    message.to = '456'
    message.content = 'replacement'
    expect((await sending).success).toBe(true)
    expect(posts).toHaveLength(2)
    expect(posts[1]).toBe(posts[0])
  }
})

it('prevents partial bot sends when multiple channels are supplied and unwraps a single channel', async () => {
  for (const Driver of [SlackDriver, DiscordDriver]) {
    const channels: unknown[] = []
    const driver = new Driver({ botToken: 'scoped' }, { fetch: transport((url, init) => {
      channels.push(JSON.parse(String(init.body)).channel ?? url.split('/').at(-2))
      return Response.json({ ok: true, ts: 'a', id: 'b' })
    }) })
    expect((await driver.send({ to: ['123', '456'], content: 'hello' })).success).toBe(false)
    expect((await driver.send({ to: ['123'], content: 'hello' })).success).toBe(true)
    expect(channels).toEqual(['123'])
  }
})

it('keeps malformed bot acknowledgements uncertain without calling success handlers', async () => {
  for (const Driver of [SlackDriver, DiscordDriver]) {
    for (const body of [null, {}, { ok: 'false', ts: 'value', id: 42 }, { ok: true, ts: ' ', id: ' ' }]) {
      let accepted = false
      const driver = new Driver({ botToken: 'scoped' }, { fetch: transport(() => Response.json(body)) })
      const result = await driver.send({ to: '123', content: 'hello', onSuccess: () => { accepted = true } })
      expect(result).toMatchObject({ success: false, data: { outcome: 'unknown' } })
      expect(accepted).toBe(false)
    }
  }
})

it('does not credit a Meta acknowledgement to the wrong recipient', async () => {
  for (const receipt of [{ recipient_id: '456', message_id: 'other' }, { recipient_id: '789', message_id: 123 }]) {
    const client = new MetaMessagingClient({ provider: 'messenger', accountId: '123', apiVersion: 'v27.0', accessToken: 'token' }, { fetch: transport(() => Response.json(receipt)) })
    const result = await client.sendText('789', 'hello')
    expect(result.outcome).toBe('unknown')
    expect(result.messageId).toBeUndefined()
  }
})

it('retains the provider failure when the application error hook rejects', async () => {
  const driver = new SlackDriver({ botToken: 'scoped' }, { fetch: transport(() => new Response(null, { status: 503 })) })
  const result = await driver.send({ to: '123', content: 'hello', onError: async () => { throw new Error('hook failed') } })
  expect(result).toMatchObject({ success: false, data: { outcome: 'unknown', httpStatus: 503 } })
})

it('posts a Slack webhook reply in the requested thread', async () => {
  let payload: unknown
  const driver = new SlackDriver({ webhookUrl: 'https://hooks.slack.com/services/T/B/X' }, { fetch: transport((url, init) => {
    payload = JSON.parse(String(init.body))
    return new Response('ok')
  }) })
  await driver.send({ content: 'reply', data: { threadTs: '123.456' } })
  expect(payload).toMatchObject({ text: 'reply', thread_ts: '123.456' })
})
