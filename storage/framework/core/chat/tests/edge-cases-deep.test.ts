import { describe, expect, it } from 'bun:test'
import { createHmac } from 'node:crypto'
import { createChatCommandRouter, send, verifySlackInteraction } from '../src/index'

function signSlack(body: string, ts: number, secret: string): string {
  return `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`
}

describe('chat inbound signature verification, router & dispatch deep edge cases', () => {
  it('verifies Slack v0 HMAC-SHA256 signatures with strict replay window and Uint8Array support', () => {
    const secret = 'slack-signing-secret-xyz'
    const now = 1_700_000_000_000
    const ts = Math.floor(now / 1000)
    const body = 'command=%2Fdeploy&text=prod'
    const sig = signSlack(body, ts, secret)

    expect(verifySlackInteraction(body, sig, ts, secret, 300, now)).toBe(true)
    expect(verifySlackInteraction(new TextEncoder().encode(body), sig, String(ts), secret, 300, now)).toBe(true)

    // Replay window boundary: 300s allowed, 301s rejected
    expect(verifySlackInteraction(body, signSlack(body, ts - 300, secret), ts - 300, secret, 300, now)).toBe(true)
    expect(verifySlackInteraction(body, signSlack(body, ts - 301, secret), ts - 301, secret, 300, now)).toBe(false)
    expect(verifySlackInteraction(body, signSlack(body, ts + 301, secret), ts + 301, secret, 300, now)).toBe(false)

    // Malformed timestamps, wrong length signature, missing secret
    expect(verifySlackInteraction(body, sig, 'not-a-number', secret, 300, now)).toBe(false)
    expect(verifySlackInteraction(body, sig, '-10', secret, 300, now)).toBe(false)
    expect(verifySlackInteraction(body, 'v0=short', ts, secret, 300, now)).toBe(false)
    expect(verifySlackInteraction(body, sig, ts, '', 300, now)).toBe(false)
    expect(verifySlackInteraction(body, null, ts, secret, 300, now)).toBe(false)
  })

  it('routes signed Slack slash commands and rejects unsigned or unknown requests cleanly', async () => {
    const secret = 'router-secret'
    const now = 1_700_000_000_000
    const ts = Math.floor(now / 1000)
    const router = createChatCommandRouter()
    expect(() => router.command('///', () => 'nope')).toThrow(TypeError)
    expect(() => router.action('   ', () => 'nope')).toThrow(TypeError)
    router.command('/deploy', ctx => ({ text: `Deploying ${ctx.text}`, ephemeral: true }))
    router.action(/^approve:(\d+)$/, ctx => `Approved #${ctx.match?.[1]}`)
    router.fallback(ctx => `Unhandled: ${ctx.kind}`)

    const actionReply = await router.dispatch({ platform: 'slack', kind: 'action', actionId: 'approve:42', raw: {} })
    expect(actionReply).toBe('Approved #42')
    const fallbackReply = await router.dispatch({ platform: 'slack', kind: 'command', command: 'unknown', text: '', args: {}, raw: {} })
    expect(fallbackReply).toBe('Unhandled: command')

    const body = 'command=%2Fdeploy&text=staging&user_id=U1&user_name=chris&channel_id=C1&team_id=T1'
    const req = new Request('https://app.example.com/slack', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Slack-Request-Timestamp': String(ts),
        'X-Slack-Signature': signSlack(body, ts, secret),
      },
      body,
    })

    const res = await router.handleSlackRequest(req, { signingSecret: secret, now })
    expect(res.status).toBe(200)
    const json = await res.json() as { text: string, response_type: string }
    expect(json.text).toBe('Deploying staging')
    expect(json.response_type).toBe('ephemeral')

    // Invalid signature returns 401
    const badReq = new Request('https://app.example.com/slack', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Slack-Request-Timestamp': String(ts),
        'X-Slack-Signature': 'v0=bad',
      },
      body,
    })
    const unauthorized = await router.handleSlackRequest(badReq, { signingSecret: secret, now })
    expect(unauthorized.status).toBe(401)
  })

  it('returns structured error for unknown chat driver', async () => {
    const res = await send({ content: 'hello' } as never, { driver: 'irc' as 'slack' })
    expect(res.success).toBe(false)
    expect(res.message).toContain('Unknown chat driver')
  })
})
