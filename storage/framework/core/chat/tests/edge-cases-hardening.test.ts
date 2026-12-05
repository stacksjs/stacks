import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'bun:test'
import { DEFAULT_ALLOWED_MENTIONS, DiscordDriver, discordPayload, sendWebhook as sendDiscordWebhook } from '../src/drivers/discord'
import { escapeSlackText, SlackDriver, sendWebhook as sendSlackWebhook } from '../src/drivers/slack'
import { assertWebhookUrl as assertTeamsWebhookUrl } from '../src/drivers/teams'
import {
  createChatCommandRouter,
  verifyDiscordInteraction,
  verifySlackInteraction,
} from '../src/inbound'
import { chatRequest, ChatTransportError } from '../src/transport'

function signSlack(body: string, ts: number, secret: string): string {
  return `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`
}

describe('@stacksjs/chat Round 2 hardening', () => {
  it('chatRequest distinguishes missing Retry-After (undefined) from explicit Retry-After: 0 and caps at 30s', async () => {
    const mockFetch = async (status: number, headers?: Record<string, string>) =>
      chatRequest((async () => new Response('err', { status, headers })) as typeof fetch, 'https://slack.com/api/chat.postMessage', { method: 'POST' })

    // 429 without Retry-After must NOT produce retryAfterMs: 0 (Number(null) === 0 bug)
    const noHeaderErr = await mockFetch(429).catch(e => e) as ChatTransportError
    expect(noHeaderErr).toBeInstanceOf(ChatTransportError)
    expect(noHeaderErr.httpStatus).toBe(429)
    expect(noHeaderErr.retryAfterMs).toBeUndefined()

    const explicitZeroErr = await mockFetch(429, { 'retry-after': '0' }).catch(e => e) as ChatTransportError
    expect(explicitZeroErr.retryAfterMs).toBe(0)

    const cappedErr = await mockFetch(429, { 'retry-after': '120' }).catch(e => e) as ChatTransportError
    expect(cappedErr.retryAfterMs).toBe(30_000)

    // 502 and 408 map to unknown outcome (ambiguous delivery), 400 maps to rejected
    const err502 = await mockFetch(502).catch(e => e) as ChatTransportError
    expect(err502.outcome).toBe('unknown')
    const err408 = await mockFetch(408).catch(e => e) as ChatTransportError
    expect(err408.outcome).toBe('unknown')
    const err400 = await mockFetch(400).catch(e => e) as ChatTransportError
    expect(err400.outcome).toBe('rejected')
  })

  it('escapes Slack mrkdwn injection, enforces 40k character cap, and validates webhook URLs across Slack/Discord/Teams', async () => {
    expect(escapeSlackText('Alert <!channel> & <https://evil.test|Click Here>')).toBe(
      'Alert &lt;!channel&gt; &amp; &lt;https://evil.test|Click Here&gt;',
    )

    // Slack webhook URL validation (gov host allowed, credentials & non-Slack rejected)
    expect(() => new SlackDriver({ webhookUrl: 'https://hooks.slack-gov.com/services/T0/B0/SECRET' })).not.toThrow()
    expect(() => new SlackDriver({ webhookUrl: 'https://user:pass@hooks.slack.com/services/T0/B0/SECRET' })).toThrow(/credentials/)
    expect(() => new SlackDriver({ webhookUrl: 'http://hooks.slack.com/services/T0/B0/SECRET' })).toThrow(/https:\/\//)
    expect(() => new SlackDriver({ webhookUrl: 'https://evil.example/slack.com' })).toThrow(/not a Slack-owned/)

    const slackRedacted = await sendSlackWebhook('https://user:secret@hooks.slack.com/services/T/B/X', 'hi')
    expect(slackRedacted.success).toBe(false)
    expect(slackRedacted.message).not.toContain('secret')

    // Slack 40,000 char limit enforced before HTTP
    let slackCalled = false
    const slackDriver = new SlackDriver(
      { webhookUrl: 'https://hooks.slack.com/services/T0/B0/X' },
      { fetch: (async () => { slackCalled = true; return new Response('ok') }) as typeof fetch },
    )
    const tooLongSlack = await slackDriver.send({ content: 'a'.repeat(40_001) })
    expect(tooLongSlack.success).toBe(false)
    expect(slackCalled).toBe(false)

    // Discord URL validation & text/embed limits & allowed_mentions default
    expect(() => new DiscordDriver({ webhookUrl: 'https://user:pass@discord.com/api/webhooks/1/tok' })).toThrow(/credentials/)
    const badDiscordWebhook = await sendDiscordWebhook('https://discord.com/api/v10/channels/123', 'hi')
    expect(badDiscordWebhook.success).toBe(false)

    expect(discordPayload({ content: '@everyone hello', avatarUrl: 'https://cdn.example.com/a.png' })).toEqual({
      content: '@everyone hello',
      avatar_url: 'https://cdn.example.com/a.png',
      allowed_mentions: DEFAULT_ALLOWED_MENTIONS,
    })

    let discordCalled = false
    const discordDriver = new DiscordDriver(
      { botToken: 'bot-tok' },
      { fetch: (async () => { discordCalled = true; return Response.json({ id: '1' }) }) as typeof fetch },
    )
    expect((await discordDriver.send({ to: 'not-numeric', content: 'hi' })).success).toBe(false)
    expect((await discordDriver.send({ to: '1234567890', content: 'x'.repeat(2001) })).success).toBe(false)
    expect((await discordDriver.send({ to: '1234567890', subject: 's'.repeat(257), content: 'ok' })).success).toBe(false)
    expect((await discordDriver.send({ to: '1234567890', subject: 'Title', content: 'x'.repeat(4097) })).success).toBe(false)
    expect(discordCalled).toBe(false)

    // Teams webhook URL validation
    expect(() => assertTeamsWebhookUrl('https://default.environment.api.powerplatform.com/workflows/1')).not.toThrow()
    expect(() => assertTeamsWebhookUrl('https://prod-01.westus.logic.azure.com/workflows/1')).not.toThrow()
    expect(() => assertTeamsWebhookUrl('https://tenant.webhook.office.com/webhookb2/abc')).toThrow(/retired/)
    expect(() => assertTeamsWebhookUrl('https://user:pass@prod-01.westus.logic.azure.com/workflows/1')).toThrow(/credentials/)
    expect(() => assertTeamsWebhookUrl('http://prod-01.westus.logic.azure.com/workflows/1')).toThrow(/https:\/\//)
  })

  it('verifies Discord Ed25519 interactions, handles PING/commands/components, and rejects NaN Slack tolerance', async () => {
    const secret = 'slack-sec'
    const now = 1_700_000_000_000
    const ts = Math.floor(now / 1000)
    const body = JSON.stringify({ type: 'url_verification', challenge: 'chal-42' })
    const sig = signSlack(body, ts, secret)

    // NaN / Infinity tolerance must fail closed
    expect(verifySlackInteraction(body, sig, ts, secret, Number.NaN, now)).toBe(false)
    expect(verifySlackInteraction(body, sig, ts, secret, Number.POSITIVE_INFINITY, now)).toBe(false)

    // Slack url_verification challenge echoes challenge
    const router = createChatCommandRouter()
      .command('ping', ctx => ({ text: `pong:${ctx.text}`, ephemeral: true }))
      .action('confirm_btn', ctx => ({ text: `confirmed:${ctx.value ?? ''}` }))

    const urlVerifyRes = await router.handleSlackRequest(new Request('https://app.example.com/slack', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Slack-Request-Timestamp': String(ts),
        'X-Slack-Signature': sig,
      },
      body,
    }), { signingSecret: secret, now })
    expect(urlVerifyRes.status).toBe(200)
    expect(await urlVerifyRes.json()).toEqual({ challenge: 'chal-42' })

    // Real WebCrypto Ed25519 keypair for Discord interaction verification
    const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair
    const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))
    const pubHex = Buffer.from(rawPub).toString('hex')

    const signDiscord = async (timestamp: string, payload: string): Promise<string> => {
      const msg = new TextEncoder().encode(`${timestamp}${payload}`)
      const sigBuf = await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, msg)
      return Buffer.from(sigBuf).toString('hex')
    }

    const pingBody = JSON.stringify({ type: 1 })
    const dTs = '1700000000'
    const pingSig = await signDiscord(dTs, pingBody)
    expect(await verifyDiscordInteraction(pingBody, pingSig, dTs, pubHex, 300, now)).toBe(true)
    expect(await verifyDiscordInteraction(`${pingBody} `, pingSig, dTs, pubHex, 300, now)).toBe(false)
    expect(await verifyDiscordInteraction(pingBody, 'zz'.repeat(64), dTs, pubHex, 300, now)).toBe(false)
    expect(await verifyDiscordInteraction(pingBody, pingSig, dTs, 'abcd', 300, now)).toBe(false)

    const pongRes = await router.handleDiscordRequest(new Request('https://app.example.com/discord', {
      method: 'POST',
      headers: { 'x-signature-ed25519': pingSig, 'x-signature-timestamp': dTs },
      body: pingBody,
    }), { publicKey: pubHex, now })
    expect(pongRes.status).toBe(200)
    expect(await pongRes.json()).toEqual({ type: 1 })

    const cmdBody = JSON.stringify({
      type: 2,
      data: { name: 'ping', options: [{ name: 'env', value: 'prod' }] },
      user: { id: 'U1', username: 'chris' },
    })
    const cmdSig = await signDiscord(dTs, cmdBody)
    const cmdRes = await router.handleDiscordRequest(new Request('https://app.example.com/discord', {
      method: 'POST',
      headers: { 'x-signature-ed25519': cmdSig, 'x-signature-timestamp': dTs },
      body: cmdBody,
    }), { publicKey: pubHex, now })
    expect(cmdRes.status).toBe(200)
    expect(await cmdRes.json()).toEqual({ type: 4, data: { content: 'pong:env:prod', flags: 64 } })
  })
})
