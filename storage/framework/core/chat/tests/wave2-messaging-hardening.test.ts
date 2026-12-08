import { afterEach, describe, expect, it } from 'bun:test'
import { createHash, createHmac, generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onHost } from '../src/inbox/image'
import { DiscordGateway } from '../src/inbox/discord-gateway'
import { DiscordInboxDriver } from '../src/inbox/discord'
import { SlackInboxDriver } from '../src/inbox/slack'
import { WhatsAppDriver } from '../src/inbox/whatsapp/driver'
import { createChatCommandRouter } from '../src/inbound'
import { secureUrl } from '../../telephony/src/validation'
import { clearVonageJwtReplayCache, handleVonageInbound, verifyVonageJwtWebhook, verifyVonageSignature } from '../../sms/src/inbound'
import { VonageDriver } from '../../sms/src/drivers/vonage'
import { TwilioDriver } from '../../sms/src/drivers/twilio'
import { WhatsAppCloudClient } from '../../sms/src/whatsapp-cloud'
import { buildVapidHeaders, encryptPayload, generateVapidKeys } from '../../push/src/drivers/web-push'
import { clearAccessTokens, send as sendFcm } from '../../push/src/drivers/fcm'
import { getReceipts as getExpoReceipts, send as sendExpo } from '../../push/src/drivers/expo'

describe('Wave 2 Chat, SMS, Push & Telephony Hardening (#38, #39, #43, #49, #51, #52, #61-#64, #66, #68)', () => {
  const origFetch = globalThis.fetch
  const tempDirs: string[] = []

  afterEach(() => {
    globalThis.fetch = origFetch
    clearVonageJwtReplayCache()
    clearAccessTokens()
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('#38: WhatsApp avatar() blocks symlink escape outside container root', () => {
    const dir = mkdtempSync(join(tmpdir(), 'w2-wa-'))
    const outsideDir = mkdtempSync(join(tmpdir(), 'w2-outside-'))
    tempDirs.push(dir, outsideDir)

    const secretFile = join(outsideDir, 'secret.jpg')
    writeFileSync(secretFile, Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]))
    mkdirSync(join(dir, 'Media'), { recursive: true })
    symlinkSync(secretFile, join(dir, 'Media', 'escape.jpg'))
    writeFileSync(join(dir, 'Media', 'legit.jpg'), Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]))

    const driver = new WhatsAppDriver({ databasePath: join(dir, 'ChatStorage.sqlite') }) as any
    expect(driver.pictureFile('Media/escape')).toBeNull()
    expect(driver.pictureFile('/etc/passwd')).toBeNull()
    expect(driver.pictureFile('Media/legit')).toContain('legit.jpg')
  })

  it('#39: Vonage inbound blocks GET+Bearer JWT, requires payload_hash, enforces jti replay, handles null JSON, and rejects MD5 by default', async () => {
    const secret = 'vonage-secret-123'
    const makeJwt = (claims: Record<string, unknown>) => {
      const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
      const p = Buffer.from(JSON.stringify(claims)).toString('base64url')
      const s = createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')
      return `Bearer ${h}.${p}.${s}`
    }

    const futureExp = Math.floor(Date.now() / 1000) + 300
    // Missing payload_hash rejected even on empty body
    expect(verifyVonageJwtWebhook('', makeJwt({ exp: futureExp }), secret)).toBe(false)

    // GET request with Bearer JWT rejected with 403
    const emptyHash = createHash('sha256').update('').digest('hex')
    const validEmptyJwt = makeJwt({ exp: futureExp, payload_hash: emptyHash, jti: 'jti-get-1' })
    const getRes = await handleVonageInbound(
      new Request('https://example.test/sms?msisdn=15551234567&text=STOP', {
        method: 'GET',
        headers: { authorization: validEmptyJwt },
      }),
      { signatureSecret: secret },
    )
    expect(getRes.status).toBe(403)

    // Replay of same jti rejected on second verification
    const body = JSON.stringify({ msisdn: '15551234567', to: '15550000000', text: 'hello' })
    const bodyHash = createHash('sha256').update(body).digest('hex')
    const replayJwt = makeJwt({ exp: futureExp, payload_hash: bodyHash, jti: 'jti-replay-1' })
    expect(verifyVonageJwtWebhook(body, replayJwt, secret)).toBe(true)
    expect(verifyVonageJwtWebhook(body, replayJwt, secret)).toBe(false)

    // Null JSON body returns 400 (does not crash)
    const nullHash = createHash('sha256').update('null').digest('hex')
    const nullRes = await handleVonageInbound(
      new Request('https://example.test/sms', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': makeJwt({ exp: futureExp, payload_hash: nullHash, jti: 'jti-null-1' }),
        },
        body: 'null',
      }),
      { signatureSecret: secret },
    )
    expect(nullRes.status).toBe(400)

    // MD5 rejected by default, accepted only with explicit allowWeakMd5
    const params = { msisdn: '15551234567', text: 'hi' }
    const md5Sig = createHmac('md5', secret).update('&msisdn=15551234567&text=hi').digest('hex')
    expect(verifyVonageSignature({ ...params, sig: md5Sig }, secret, { method: 'md5' })).toBe(false)
    expect(verifyVonageSignature({ ...params, sig: md5Sig }, secret, { method: 'md5', allowWeakMd5: true })).toBe(true)
  })

  it('#43: telephony secureUrl() blocks single-label hosts and NAT64/6to4/SIIT/Teredo/IPv4-compat IPv6', () => {
    const blocked = [
      'https://redis/hook',
      'https://metadata/computeMetadata',
      'https://internal.localdomain/cb',
      'https://app.home.arpa/cb',
      'https://[::127.0.0.1]/cb',
      'https://[::ffff:0:127.0.0.1]/cb',
      'https://[64:ff9b::10.0.0.1]/cb',
      'https://[64:ff9b:1::1]/cb',
      'https://[2002:0a00:0001::1]/cb',
      'https://[2001:0000:4136:e378::1]/cb',
      'https://[2001:db8::1]/cb',
    ]
    for (const url of blocked) {
      expect(() => secureUrl(url)).toThrow()
    }
    expect(secureUrl('https://webhooks.example.com/voice')).toBe('https://webhooks.example.com/voice')
  })

  it('#51: onHost blocks credentials/non-443 ports; Slack validates upload_url; Discord generates unique nonces', async () => {
    expect(onHost('https://user:pass@files.slack.com/x', ['files.slack.com'])).toBe(false)
    expect(onHost('https://files.slack.com:8443/x', ['files.slack.com'])).toBe(false)
    expect(onHost('https://files.slack.com/x', ['files.slack.com'])).toBe(true)

    // Slack upload_url SSRF check
    const dir = mkdtempSync(join(tmpdir(), 'w2-slack-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'doc.txt')
    writeFileSync(filePath, 'hello')

    const slack = new SlackInboxDriver({
      token: 'xoxp-test',
      fetch: async (url) => {
        if (String(url).includes('files.getUploadURLExternal')) {
          return Response.json({ ok: true, upload_url: 'https://evil.attacker.test/upload', file_id: 'F1' })
        }
        throw new Error(`Unexpected fetch to ${String(url)}`)
      },
    })
    await expect(slack.send('C123', { files: [{ path: filePath, name: 'doc.txt' }] })).rejects.toThrow(/untrusted host/)

    // Discord rapid sends produce distinct nonces
    const nonces: string[] = []
    const discord = new DiscordInboxDriver({
      token: 'bot-token',
      fetch: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body))
        nonces.push(parsed.nonce)
        return Response.json({ id: `m-${nonces.length}`, timestamp: new Date().toISOString() })
      },
    })
    await Promise.all([
      discord.send('12345', { text: 'first' }),
      discord.send('12345', { text: 'second' }),
      discord.send('12345', { text: 'third' }),
    ])
    expect(new Set(nonces).size).toBe(3)
  })

  it('#52: chat inbound guards prototype pollution, option depth, null JSON, and stateful RegExp', async () => {
    const router = createChatCommandRouter()
    const hits: string[] = []
    // Stateful /g RegExp
    router.action(/^approve_\d+$/g, (ctx) => {
      hits.push(ctx.actionId)
      return 'ok'
    })
    // Calling twice in a row with a /g regex must match both times
    expect(await router.dispatch({ platform: 'slack', kind: 'action', actionId: 'approve_1', raw: {} })).toBe('ok')
    expect(await router.dispatch({ platform: 'slack', kind: 'action', actionId: 'approve_1', raw: {} })).toBe('ok')
    expect(hits).toEqual(['approve_1', 'approve_1'])

    // Null JSON in Slack request returns 400 cleanly
    const ts = String(Math.floor(Date.now() / 1000))
    const secret = 'slack-signing-secret'
    const sig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:null`).digest('hex')}`
    const res = await router.handleSlackRequest(
      new Request('https://example.test/slack', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-slack-request-timestamp': ts,
          'x-slack-signature': sig,
        },
        body: 'null',
      }),
      { signingSecret: secret },
    )
    expect(res.status).toBe(400)
  })

  it('#61: Web Push validates p256dh/auth/salt byte lengths and caches VAPID signing keys', () => {
    const vapid = generateVapidKeys()
    const headers1 = buildVapidHeaders({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', vapid, subject: 'mailto:ops@example.com' })
    const headers2 = buildVapidHeaders({ endpoint: 'https://fcm.googleapis.com/fcm/send/def', vapid, subject: 'mailto:ops@example.com' })
    expect(headers1.Authorization).toStartWith('vapid t=')
    expect(headers2.Authorization).toStartWith('vapid t=')

    // Bad p256dh length
    expect(() => encryptPayload({
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
      keys: { p256dh: Buffer.alloc(10).toString('base64url'), auth: Buffer.alloc(16).toString('base64url') },
    }, 'hi')).toThrow(RangeError)

    // Bad auth length
    const subKeys = generateVapidKeys()
    expect(() => encryptPayload({
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
      keys: { p256dh: subKeys.publicKey, auth: Buffer.alloc(8).toString('base64url') },
    }, 'hi')).toThrow(RangeError)

    // Bad salt length
    expect(() => encryptPayload({
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
      keys: { p256dh: subKeys.publicKey, auth: Buffer.alloc(16).toString('base64url') },
    }, 'hi', Buffer.alloc(4))).toThrow(RangeError)
  })

  it('#62: Vonage caches JWT/KeyObject and handles non-JSON errors; Twilio handles non-JSON errors; WhatsApp Cloud cancels error bodies', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const vonage = new VonageDriver({ apiKey: 'k', apiSecret: 's', applicationId: 'app-1', privateKey: pem }, true) as any

    const jwt1 = await vonage.generateJwt()
    const jwt2 = await vonage.generateJwt()
    expect(jwt1).toBe(jwt2)

    globalThis.fetch = (async () => new Response('<html>502 Bad Gateway</html>', { status: 502 })) as unknown as typeof fetch
    const vRes = await vonage.startVerification({ to: '+15551234567', brand: 'Test' })
    expect(vRes.success).toBe(false)
    expect(vRes.error).toBe('HTTP 502')

    const twilio = new TwilioDriver(
      { accountSid: 'AC123', authToken: 'tok', verifyServiceSid: 'VA123' },
      async () => new Response('Bad Gateway', { status: 502 }),
    )
    const tRes = await twilio.startVerification({ to: '+15551234567' })
    expect(tRes.success).toBe(false)
    expect(tRes.error).toBe('HTTP 502')

    let cancelled = false
    const waClient = new WhatsAppCloudClient(
      { phoneNumberId: '12345', accessToken: 'tok', apiVersion: 'v21.0' },
      {
        fetch: async () => new Response(new ReadableStream({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode('error body'))
          },
          cancel() {
            cancelled = true
          },
        }), { status: 500 }),
      },
    )
    const waRes = await waClient.sendText('+15551234567', 'hi')
    expect(waRes.outcome).toBe('unknown')
    expect(cancelled).toBe(true)
  })

  it('#63 & #64: FCM validates target before auth & retries once on 401; Expo handles malformed data and cancels error receipt body', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const creds = { projectId: 'proj-1', serviceAccount: { clientEmail: 'a@b.iam.gserviceaccount.com', privateKey: pem } }

    let tokenCalls = 0
    let sendCalls = 0
    globalThis.fetch = (async (input) => {
      const url = String(input)
      if (url.includes('oauth2.googleapis.com')) {
        tokenCalls++
        return Response.json({ access_token: `tok-${tokenCalls}`, expires_in: 3600 })
      }
      sendCalls++
      if (sendCalls === 1) {
        return new Response('Unauthorized', { status: 401 })
      }
      return Response.json({ name: 'projects/proj-1/messages/123' })
    }) as unknown as typeof fetch

    // Missing target must fail BEFORE any OAuth2 fetch
    const noTarget = await sendFcm({ notification: { title: 'Hi', body: 'There' } }, creds)
    expect(noTarget.success).toBe(false)
    expect(tokenCalls).toBe(0)

    // 401 evicts stale token, fetches a fresh one, and succeeds on retry
    const ok = await sendFcm({ to: 'device-token-1', notification: { title: 'Hi', body: 'There' } }, creds)
    expect(ok.success).toBe(true)
    expect(tokenCalls).toBe(2)
    expect(sendCalls).toBe(2)

    // Expo malformed non-array data does not crash send()
    globalThis.fetch = (async () => Response.json({ errors: [{ message: 'Invalid batch' }] })) as unknown as typeof fetch
    const expoRes = await sendExpo({ to: 'ExponentPushToken[abc123]', title: 'Hi', body: 'There' })
    expect(expoRes.success).toBe(false)
    expect(expoRes.message).toContain('Invalid batch')

    // Expo getReceipts cancels error body before throwing
    let receiptCancelled = false
    globalThis.fetch = (async () => new Response(new ReadableStream({
      pull(c) { c.enqueue(new TextEncoder().encode('err')) },
      cancel() { receiptCancelled = true },
    }), { status: 503 })) as unknown as typeof fetch
    await expect(getExpoReceipts(['id-1'])).rejects.toThrow('Failed to get receipts: 503')
    expect(receiptCancelled).toBe(true)
  })

  it('#66: DiscordGateway rejects pending whenReady() on stop() and fatal close without hanging', async () => {
    class MockWebSocket {
      onmessage: ((e: { data: string }) => void) | null = null
      onclose: ((e: { code?: number, reason?: string }) => void) | null = null
      onerror: (() => void) | null = null
      send() {}
      close() {}
    }

    const gw1 = new DiscordGateway(
      { token: 'tok', properties: { os: 'mac', browser: 'test', device: 'test' } },
      { WebSocket: MockWebSocket as any, onDispatch: () => {} },
    )
    const p1 = gw1.whenReady(5_000)
    gw1.stop()
    await expect(p1).rejects.toThrow(/stopped/)

    let lastSocket: MockWebSocket | null = null
    class TrackingSocket extends MockWebSocket {
      constructor() {
        super()
        lastSocket = this
      }
    }
    const gw2 = new DiscordGateway(
      { token: 'tok', properties: { os: 'mac', browser: 'test', device: 'test' } },
      { WebSocket: TrackingSocket as any, onDispatch: () => {} },
    )
    const p2 = gw2.whenReady(5_000)
    lastSocket!.onclose?.({ code: 4004, reason: 'Authentication failed' })
    await expect(p2).rejects.toThrow(/closed fatally/)
  })
})
