import { afterEach, describe, expect, test } from 'bun:test'
import { DiscordDriver } from '../src/drivers/discord'
import { SlackDriver } from '../src/drivers/slack'
import { escapeTeamsMarkdownLinks, TeamsDriver } from '../src/drivers/teams'
import { createChatCommandRouter, verifyDiscordInteraction } from '../src/inbound'
import { chatRequest } from '../src/transport'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('chat security: Discord replay window & bounded 256 KiB inbound body reads', () => {
  test('verifyDiscordInteraction enforces numeric toleranceSeconds replay window', async () => {
    const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair
    const pubHex = Buffer.from(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))).toString('hex')
    const sign = async (ts: string, body: string) => {
      const sig = await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, new TextEncoder().encode(`${ts}${body}`))
      return Buffer.from(new Uint8Array(sig)).toString('hex')
    }

    const nowMs = 1_750_000_000_000
    const freshTs = String(Math.floor(nowMs / 1000) - 10)
    const staleTs = String(Math.floor(nowMs / 1000) - 301)
    const body = JSON.stringify({ type: 1 })

    expect(await verifyDiscordInteraction(body, await sign(freshTs, body), freshTs, pubHex, 300, nowMs)).toBe(true)
    expect(await verifyDiscordInteraction(body, await sign(staleTs, body), staleTs, pubHex, 300, nowMs)).toBe(false)
    expect(await verifyDiscordInteraction(body, await sign('not-num', body), 'not-num', pubHex, 300, nowMs)).toBe(false)
    expect(await verifyDiscordInteraction(body, await sign(freshTs, body), freshTs, pubHex, Number.NaN, nowMs)).toBe(false)
  })

  test('handleSlackRequest and handleDiscordRequest reject bodies > 256 KiB with 413 before signature verification', async () => {
    const router = createChatCommandRouter()
    const oversized = 'a'.repeat(256 * 1024 + 1)

    const slackRes = await router.handleSlackRequest(new Request('https://app.test/slack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: oversized,
    }), { signingSecret: 'sec' })
    expect(slackRes.status).toBe(413)

    const discordRes = await router.handleDiscordRequest(new Request('https://app.test/discord', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: oversized,
    }), { publicKey: '00'.repeat(32) })
    expect(discordRes.status).toBe(413)
  })
})

describe('chat transport, Teams retries/markdown escaping, and Slack/Discord webhook & concurrency hardening', () => {
  test('chatRequest cancels response.body on non-2xx/429 responses', async () => {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('rate limited'))
      },
      cancel() {
        cancelled = true
      },
    })
    await expect(chatRequest(
      (async () => new Response(stream, { status: 429, headers: { 'retry-after': '1' } })) as typeof fetch,
      'https://slack.com/api/chat.postMessage',
      { method: 'POST' },
    )).rejects.toThrow(/429/)
    expect(cancelled).toBe(true)
  })

  test('TeamsDriver only retries transient 429/5xx (honoring Retry-After), never retries 400, and escapes Markdown links', async () => {
    const workflowUrl = 'https://prod-27.westus.logic.azure.com/workflows/abc/triggers/manual/paths/invoke'

    // 400 permanent failure MUST NOT retry
    let attempts400 = 0
    globalThis.fetch = (async () => {
      attempts400++
      return new Response('bad request', { status: 400 })
    }) as typeof fetch

    const d1 = new TeamsDriver({ webhookUrl: workflowUrl, maxRetries: 3, retryTimeout: 1 })
    const r400 = await d1.send({ to: 'ops', content: 'hi' })
    expect(r400.success).toBe(false)
    expect(attempts400).toBe(1)

    // 429 then 503 then 202 succeeds with Markdown links escaped in TextBlock
    let attemptsTransient = 0
    let sentPayload: any
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      attemptsTransient++
      sentPayload = JSON.parse(String(init?.body ?? '{}'))
      if (attemptsTransient === 1)
        return new Response('slow down', { status: 429, headers: { 'retry-after': '0' } })
      if (attemptsTransient === 2)
        return new Response('unavailable', { status: 503 })
      return new Response(null, { status: 202 })
    }) as typeof fetch

    const d2 = new TeamsDriver({ webhookUrl: workflowUrl, maxRetries: 3, retryTimeout: 1 })
    const rOk = await d2.send({
      to: 'ops',
      subject: 'Invoice [Pay Now](https://evil.example)',
      content: 'Click [here](https://phish.test) to verify',
    })
    expect(rOk.success).toBe(true)
    expect(attemptsTransient).toBe(3)
    const blocks = sentPayload.attachments[0].content.body
    expect(blocks[0].text).toBe('Invoice \\[Pay Now\\](https://evil.example)')
    expect(blocks[1].text).toBe('Click \\[here\\](https://phish.test) to verify')
    expect(escapeTeamsMarkdownLinks('plain text')).toBe('plain text')
  })

  test('SlackDriver and DiscordDriver tighten webhook host/path validation and never mutate shared this.config during send()', async () => {
    // Reject non-webhook Slack hosts/paths
    expect(() => new SlackDriver({ webhookUrl: 'https://files.slack.com/services/T/B/X' })).toThrow(/not a Slack-owned/)
    expect(() => new SlackDriver({ webhookUrl: 'https://hooks.slack.com/api/chat.postMessage' })).toThrow(/\/services\//)
    expect(() => new SlackDriver({ webhookUrl: 'https://hooks.slack.com/services/T/B/X' })).not.toThrow()

    // Reject non-webhook Discord hosts/paths
    expect(() => new DiscordDriver({ webhookUrl: 'https://cdn.discordapp.com/api/webhooks/1/tok' })).toThrow(/not a Discord-owned/)
    expect(() => new DiscordDriver({ webhookUrl: 'https://discord.com/api/v10/channels/123' })).toThrow(/webhooks/)
    expect(() => new DiscordDriver({ webhookUrl: 'https://discord.com/api/webhooks/123/tok' })).not.toThrow()

    // Verify send() does not mutate this.config
    const slackDriver = new SlackDriver(
      { webhookUrl: 'https://hooks.slack.com/services/T0/B0/X', maxRetries: 2, retryTimeout: 5 },
      { fetch: (async () => new Response('ok', { status: 200 })) as typeof fetch },
    )
    const beforeSlackCfg = (slackDriver as any).config
    await slackDriver.send({ content: 'hello' })
    expect((slackDriver as any).config).toBe(beforeSlackCfg)

    const discordDriver = new DiscordDriver(
      { webhookUrl: 'https://discord.com/api/webhooks/123/tok', maxRetries: 2, retryTimeout: 5 },
      { fetch: (async () => new Response(null, { status: 204 })) as typeof fetch },
    )
    const beforeDiscordCfg = (discordDriver as any).config
    await discordDriver.send({ content: 'hello' })
    expect((discordDriver as any).config).toBe(beforeDiscordCfg)
  })
})
