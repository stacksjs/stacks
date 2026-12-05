import { describe, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import {
  createChatCommandRouter,
  verifyDiscordInteraction,
  verifySlackInteraction,
} from '../src'

function signSlack(body: string, timestamp: number, secret: string): string {
  return `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex')}`
}

async function createDiscordKeypair(): Promise<{ publicKeyHex: string, sign: (body: string, timestamp: string) => Promise<string> }> {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))
  const publicKeyHex = Buffer.from(pubRaw).toString('hex')
  return {
    publicKeyHex,
    async sign(body: string, timestamp: string) {
      const msg = new TextEncoder().encode(`${timestamp}${body}`)
      const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, msg))
      return Buffer.from(sig).toString('hex')
    },
  }
}

describe('verifySlackInteraction', () => {
  const secret = 'slack-signing-secret-xyz'

  test('verifies valid v0 HMAC-SHA256 signatures and guards against timestamp replays', () => {
    const nowMs = 1_700_000_000_000
    const ts = Math.floor(nowMs / 1000) - 30
    const body = 'token=abc&command=%2Fdeploy&text=production'
    const sig = signSlack(body, ts, secret)

    expect(verifySlackInteraction(body, sig, ts, secret, 300, nowMs)).toBe(true)
    expect(verifySlackInteraction(`${body}&extra=1`, sig, ts, secret, 300, nowMs)).toBe(false)
    expect(verifySlackInteraction(body, sig, ts, 'wrong-secret', 300, nowMs)).toBe(false)

    // Replay outside 5-minute window is rejected even with valid signature
    const staleTs = Math.floor(nowMs / 1000) - 600
    const staleSig = signSlack(body, staleTs, secret)
    expect(verifySlackInteraction(body, staleSig, staleTs, secret, 300, nowMs)).toBe(false)
    expect(verifySlackInteraction(body, sig, 'not-a-timestamp', secret, 300, nowMs)).toBe(false)
  })
})

describe('verifyDiscordInteraction', () => {
  test('verifies valid Ed25519 signatures via WebCrypto and rejects tampering, replay, or malformed hex', async () => {
    const { publicKeyHex, sign } = await createDiscordKeypair()
    const nowMs = 1_700_000_000_000
    const timestamp = '1700000000'
    const body = JSON.stringify({ type: 1 })
    const sigHex = await sign(body, timestamp)

    expect(await verifyDiscordInteraction(body, sigHex, timestamp, publicKeyHex, 300, nowMs)).toBe(true)
    expect(await verifyDiscordInteraction(`${body} `, sigHex, timestamp, publicKeyHex, 300, nowMs)).toBe(false)
    expect(await verifyDiscordInteraction(body, sigHex, '1700000001', publicKeyHex, 300, nowMs)).toBe(false)
    expect(await verifyDiscordInteraction(body, 'deadbeef', timestamp, publicKeyHex, 300, nowMs)).toBe(false)
    expect(await verifyDiscordInteraction(body, sigHex, timestamp, 'not-hex', 300, nowMs)).toBe(false)
    // Stale replay beyond tolerance is rejected
    expect(await verifyDiscordInteraction(body, sigHex, timestamp, publicKeyHex, 300, nowMs + 600_000)).toBe(false)
  })
})

describe('createChatCommandRouter', () => {
  test('routes Slack slash commands, interactive components, URL verification, and rejects bad signatures', async () => {
    const secret = 'slack-router-secret'
    const nowMs = 1_700_000_000_000
    const ts = Math.floor(nowMs / 1000)

    const router = createChatCommandRouter()
      .command('/deploy', ctx => ({
        text: `Deploying ${ctx.text} for ${ctx.userName}`,
        ephemeral: false,
      }))
      .action(/^approve_pr_(\d+)$/, ctx => ({
        text: `Approved PR #${ctx.match?.[1]} (${ctx.value})`,
      }))
      .fallback(ctx => `Unhandled ${ctx.kind}`)

    // 1. Slash command
    const cmdBody = new URLSearchParams({
      command: '/deploy',
      text: 'staging',
      user_id: 'U123',
      user_name: 'chris',
      channel_id: 'C123',
    }).toString()
    const cmdRes = await router.handleSlackRequest(new Request('https://app.test/slack', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Slack-Request-Timestamp': String(ts),
        'X-Slack-Signature': signSlack(cmdBody, ts, secret),
      },
      body: cmdBody,
    }), { signingSecret: secret, now: nowMs })

    expect(cmdRes.status).toBe(200)
    expect(await cmdRes.json()).toEqual({
      response_type: 'in_channel',
      text: 'Deploying staging for chris',
    })

    // 2. Interactive button callback with RegExp matching
    const interactiveBody = new URLSearchParams({
      payload: JSON.stringify({
        type: 'block_actions',
        user: { id: 'U123', username: 'chris' },
        actions: [{ action_id: 'approve_pr_42', value: 'merge' }],
      }),
    }).toString()
    const actRes = await router.handleSlackRequest(new Request('https://app.test/slack', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Slack-Request-Timestamp': String(ts),
        'X-Slack-Signature': signSlack(interactiveBody, ts, secret),
      },
      body: interactiveBody,
    }), { signingSecret: secret, now: nowMs })

    expect(actRes.status).toBe(200)
    expect(await actRes.json()).toEqual({
      response_type: 'ephemeral',
      text: 'Approved PR #42 (merge)',
    })

    // 3. URL verification challenge
    const challengeBody = JSON.stringify({ type: 'url_verification', challenge: 'chal-xyz' })
    const chalRes = await router.handleSlackRequest(new Request('https://app.test/slack', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Slack-Request-Timestamp': String(ts),
        'X-Slack-Signature': signSlack(challengeBody, ts, secret),
      },
      body: challengeBody,
    }), { signingSecret: secret, now: nowMs })
    expect(chalRes.status).toBe(200)
    expect(await chalRes.json()).toEqual({ challenge: 'chal-xyz' })

    // 4. Invalid signature -> 401
    const badRes = await router.handleSlackRequest(new Request('https://app.test/slack', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Slack-Request-Timestamp': String(ts),
        'X-Slack-Signature': 'v0=invalid',
      },
      body: cmdBody,
    }), { signingSecret: secret, now: nowMs })
    expect(badRes.status).toBe(401)
  })

  test('routes Discord PING, slash commands, interactive components, and rejects invalid Ed25519 signatures', async () => {
    const { publicKeyHex, sign } = await createDiscordKeypair()
    const nowMs = 1_700_000_000_000
    const timestamp = '1700000000'

    const router = createChatCommandRouter()
      .command('status', ctx => ({
        text: `Service ${String(ctx.args.env)} is healthy`,
        ephemeral: true,
      }))
      .action('confirm_rollback', ctx => `Rollback confirmed by ${ctx.userName}`)

    // 1. PING -> PONG
    const pingBody = JSON.stringify({ type: 1 })
    const pingRes = await router.handleDiscordRequest(new Request('https://app.test/discord', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature-Timestamp': timestamp,
        'X-Signature-Ed25519': await sign(pingBody, timestamp),
      },
      body: pingBody,
    }), { publicKey: publicKeyHex, now: nowMs })
    expect(pingRes.status).toBe(200)
    expect(await pingRes.json()).toEqual({ type: 1 })

    // 2. APPLICATION_COMMAND
    const cmdBody = JSON.stringify({
      type: 2,
      channel_id: 'ch-1',
      guild_id: 'g-1',
      member: { user: { id: 'u-1', username: 'alice' } },
      data: { name: 'status', options: [{ name: 'env', value: 'prod' }] },
    })
    const cmdRes = await router.handleDiscordRequest(new Request('https://app.test/discord', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature-Timestamp': timestamp,
        'X-Signature-Ed25519': await sign(cmdBody, timestamp),
      },
      body: cmdBody,
    }), { publicKey: publicKeyHex, now: nowMs })
    expect(cmdRes.status).toBe(200)
    expect(await cmdRes.json()).toEqual({
      type: 4,
      data: { content: 'Service prod is healthy', flags: 64 },
    })

    // 3. MESSAGE_COMPONENT
    const compBody = JSON.stringify({
      type: 3,
      member: { user: { id: 'u-2', username: 'bob' } },
      data: { custom_id: 'confirm_rollback' },
    })
    const compRes = await router.handleDiscordRequest(new Request('https://app.test/discord', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature-Timestamp': timestamp,
        'X-Signature-Ed25519': await sign(compBody, timestamp),
      },
      body: compBody,
    }), { publicKey: publicKeyHex, now: nowMs })
    expect(compRes.status).toBe(200)
    expect(await compRes.json()).toEqual({
      type: 4,
      data: { content: 'Rollback confirmed by bob' },
    })

    // 4. Invalid signature -> 401
    const badRes = await router.handleDiscordRequest(new Request('https://app.test/discord', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature-Timestamp': timestamp,
        'X-Signature-Ed25519': '00'.repeat(64),
      },
      body: pingBody,
    }), { publicKey: publicKeyHex, now: nowMs })
    expect(badRes.status).toBe(401)
  })
})
